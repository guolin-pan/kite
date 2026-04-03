/**
 * Chat interaction module — handles SSE streaming, message display, and Markdown rendering.
 */

const ChatModule = {
    isStreaming: false,
    _abortController: null,
    _userScrolledUp: false,
    _streamingSessionId: null,

    // Background stream tracking: sessionId → { content, reasoning, done, abortCtrl, onChunk }
    _bgStreams: new Map(),

    _tw: {
        queue: '',
        displayed: '',
        timer: null,
        bubbleEl: null,
        charsPerFrame: 3,
        done: false,
        onFinish: null,
    },

    _reasoning: {
        panelEl: null,
        contentEl: null,
        text: '',
        _userScrolledUp: false,
    },

    _actionLog: {
        listEl: null,        // the action <ul> inside reasoning panel
        activeItems: new Map(), // tool_call_id → li element
    },

    _twStart(bubbleEl) {
        const tw = this._tw;
        tw.queue = '';
        tw.displayed = '';
        tw.bubbleEl = bubbleEl;
        tw.done = false;
        tw.onFinish = null;
        if (tw.timer) cancelAnimationFrame(tw.timer);
        tw.timer = null;
    },

    _twPush(text) {
        this._tw.queue += text;
        this._twSchedule();
    },

    _twSchedule() {
        if (this._tw.timer) return;
        this._tw.timer = requestAnimationFrame(() => this._twTick());
    },

    _twTick() {
        const tw = this._tw;
        tw.timer = null;

        if (tw.queue.length === 0) {
            if (tw.done && tw.onFinish) {
                tw.onFinish();
                tw.onFinish = null;
            }
            return;
        }

        const pending = tw.queue.length;
        let chars = tw.charsPerFrame;
        if (pending > 200) chars = Math.min(20, Math.ceil(pending / 10));
        else if (pending > 50) chars = Math.min(10, Math.ceil(pending / 5));

        const chunk = tw.queue.slice(0, chars);
        tw.queue = tw.queue.slice(chars);
        tw.displayed += chunk;

        this.renderMarkdown(tw.bubbleEl, tw.displayed);
        this.scrollToBottom();

        this._twSchedule();
    },

    _twFlush() {
        const tw = this._tw;
        if (tw.timer) {
            cancelAnimationFrame(tw.timer);
            tw.timer = null;
        }
        if (tw.queue.length > 0) {
            tw.displayed += tw.queue;
            tw.queue = '';
            this.renderMarkdown(tw.bubbleEl, tw.displayed);
            this.scrollToBottom();
        }
    },

    async sendMessage(message) {
        if (!message.trim() || this.isStreaming) return;
        if (!SessionManager.currentSessionId) {
            await SessionManager.createSession();
        }

        // Parse slash command from message (e.g. /instruction:name rest of message)
        let slashCommand = null;
        const fullMessage = message;  // preserve original for display
        if (typeof SlashMenu !== 'undefined') {
            SlashMenu.hide();
            const parsed = SlashMenu.extractCommand(message);
            if (parsed) {
                slashCommand = { kind: parsed.kind, name: parsed.name };
                message = parsed.rest || message;  // rest goes to AI; keep original if rest is empty
            }
        }

        const sessionId = SessionManager.currentSessionId;
        const isFirstMessage = document.getElementById('messages').querySelectorAll('.message.user').length === 0;

        // Show the full message in user bubble (with slash tag highlighted if valid)
        this.appendMessage('user', fullMessage, null, slashCommand);
        this.forceScrollToBottom();

        const abortCtrl = new AbortController();
        this.isStreaming = true;
        this._streamingSessionId = sessionId;
        this._abortController = abortCtrl;
        this._setWorkingUI(true);
        SessionManager._updateDot(sessionId);
        document.getElementById('user-input').value = '';
        document.getElementById('user-input').style.height = 'auto';
        const hl = document.getElementById('input-highlight');
        if (hl) hl.textContent = '\n';

        const bubbleEl = this.createAssistantBubble();
        bubbleEl.innerHTML = '<span class="working-indicator">Working...</span>';
        let firstTokenReceived = false;

        this.forceScrollToBottom();
        this._twStart(bubbleEl);

        // Register background stream state for this session
        const bgState = {
            content: '',
            reasoning: '',
            actions: [],   // {type, ...} history for reattach
            thinkingLog: [],  // interleaved [{type:'reasoning',text}, {type:'action',data}]
            done: false,
            abortCtrl: abortCtrl,
            // onChunk callback — when session is active, pushes to UI;
            // when detached (session switched away), accumulates silently.
            onChunk: null,
        };
        this._bgStreams.set(sessionId, bgState);

        // Attach live UI handler
        bgState.onChunk = (type, delta) => {
            if (type === 'content') {
                if (!firstTokenReceived) {
                    firstTokenReceived = true;
                    bubbleEl.innerHTML = '';
                    this._addCopyButton(bubbleEl);
                }
                this._twPush(delta);
            } else if (type === 'reasoning') {
                if (!firstTokenReceived) {
                    firstTokenReceived = true;
                    bubbleEl.innerHTML = '';
                    this._addCopyButton(bubbleEl);
                }
                if (this._reasoning.panelEl) {
                    this._reasoning.panelEl.classList.remove('hidden');
                    this._reasoning.panelEl.open = true;
                }
                this._appendReasoning(delta);
                this.scrollToBottom();
            } else if (type === 'action') {
                this._handleAction(delta);
            } else if (type === 'error') {
                this._twPush(delta);
            }
        };

        // Run the fetch/stream loop — this continues even after session switch
        this._runStream(sessionId, message, abortCtrl, bgState, isFirstMessage, bubbleEl, slashCommand);
    },

    async _runStream(sessionId, message, abortCtrl, bgState, isFirstMessage, bubbleEl, slashCommand) {
        try {
            const body = { session_id: sessionId, message: message };
            if (slashCommand) {
                body.slash_command = slashCommand;
            }
            const resp = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: abortCtrl.signal,
            });

            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({ detail: resp.statusText }));
                throw new Error(errData.detail || `HTTP ${resp.status}`);
            }

            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let streamDone = false;

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });

                let boundary;
                while ((boundary = buffer.indexOf('\n\n')) !== -1) {
                    const eventBlock = buffer.slice(0, boundary);
                    buffer = buffer.slice(boundary + 2);

                    for (const line of eventBlock.split('\n')) {
                        if (!line.startsWith('data:')) continue;
                        const dataStr = line.slice(5).trim();
                        if (!dataStr) continue;
                        try {
                            const data = JSON.parse(dataStr);
                            if (data.content) {
                                bgState.content += data.content;
                                if (bgState.onChunk) bgState.onChunk('content', data.content);
                            }
                            if (data.reasoning) {
                                bgState.reasoning += data.reasoning;
                                bgState.thinkingLog.push({type: 'reasoning', text: data.reasoning});
                                if (bgState.onChunk) bgState.onChunk('reasoning', data.reasoning);
                            }
                            if (data.action) {
                                bgState.actions.push(data.action);
                                bgState.thinkingLog.push({type: 'action', data: data.action});
                                if (bgState.onChunk) bgState.onChunk('action', data.action);
                            }
                            if (data.title) {
                                // Real-time title update from SDK
                                SessionManager.onTitleChanged(sessionId, data.title);
                            }
                            if (data.error) {
                                const errText = `\n\n**Error:** ${data.error}`;
                                bgState.content += errText;
                                if (bgState.onChunk) bgState.onChunk('error', errText);
                            }
                            if (data.status === 'complete' || data.error) {
                                streamDone = true;
                            }
                        } catch (e) { /* skip invalid JSON */ }
                    }
                }

                if (streamDone) break;
            }

            // Stream finished — finalize UI if this session is still active
            const isActive = (this._streamingSessionId === sessionId);
            if (isActive) {
                this._tw.done = true;
                if (this._tw.queue.length > 0) {
                    await new Promise(resolve => {
                        this._tw.onFinish = resolve;
                        this._twSchedule();
                    });
                }

                // Finalize thinking panel: collapse and update summary
                if (this._reasoning.panelEl) {
                    const hasReasoning = !!bgState.reasoning;
                    const hasActions = bgState.actions.length > 0;
                    if (hasReasoning || hasActions) {
                        this._reasoning.panelEl.open = false;
                        const summary = this._reasoning.panelEl.querySelector('summary');
                        if (summary) {
                            const nTools = bgState.actions.filter(a => a.type === 'tool_start').length;
                            const parts = [];
                            if (hasReasoning) parts.push('Thinking');
                            if (nTools > 0) parts.push(`${nTools} tool call${nTools > 1 ? 's' : ''}`);
                            summary.textContent = parts.join(' + ') + ' (click to expand)';
                        }
                    }
                }

                // Finalize action log: mark any still-running items as done
                if (this._actionLog.activeItems.size > 0) {
                    for (const [, item] of this._actionLog.activeItems) {
                        item.classList.remove('running');
                        item.classList.add('done');
                        const spinner = item.querySelector('.spinner');
                        if (spinner) spinner.className = 'action-status done-mark';
                    }
                    this._actionLog.activeItems.clear();
                }

                if (!bgState.content) {
                    this.renderMarkdown(bubbleEl, 'Processing complete. Please check the results.');
                }
            }

            // Refresh session list
            await SessionManager.loadSessions();

        } catch (err) {
            const isActive = (this._streamingSessionId === sessionId);
            if (isActive) this._twFlush();
            if (err.name !== 'AbortError') {
                const errText = `**Error:** ${err.message}`;
                bgState.content = errText;
                if (isActive) this.renderMarkdown(bubbleEl, errText);
            }
        } finally {
            bgState.done = true;
            bgState.onChunk = null;
            this._bgStreams.delete(sessionId);

            if (this._streamingSessionId === sessionId) {
                this.isStreaming = false;
                this._streamingSessionId = null;
                this._abortController = null;
                this._setWorkingUI(false);
                this._userScrolledUp = false;
                this.scrollToBottom();
                SessionManager._updateDot(sessionId);
            } else {
                // Background stream finished — mark as complete for notification dot
                SessionManager.markComplete(sessionId);
            }
        }
    },

    _setWorkingUI(working) {
        const input = document.getElementById('user-input');
        const modelSelector = document.getElementById('model-selector');
        if (working) {
            document.querySelector('.send-group').classList.add('hidden');
            document.getElementById('btn-stop').classList.remove('hidden');
            document.getElementById('chat-header').classList.add('working');
            input.disabled = true;
            input.placeholder = 'Waiting for response...';
            modelSelector.disabled = true;
        } else {
            document.querySelector('.send-group').classList.remove('hidden');
            document.getElementById('btn-stop').classList.add('hidden');
            document.getElementById('chat-header').classList.remove('working');
            input.disabled = false;
            input.placeholder = 'Type your message... (Enter to send)';
            modelSelector.disabled = false;
        }
    },

    /**
     * Detach UI from the current stream (for session switch) without aborting it.
     * The fetch continues in the background via _bgStreams.
     */
    detachStreamingUI() {
        const sid = this._streamingSessionId;
        if (sid) {
            const bg = this._bgStreams.get(sid);
            if (bg) bg.onChunk = null;  // stop pushing to DOM
        }
        this._twFlush();
        this.isStreaming = false;
        this._streamingSessionId = null;
        this._abortController = null;
        this._setWorkingUI(false);
    },

    /**
     * Reattach UI to a background stream when switching back to a streaming session.
     * Returns true if reattached, false if no active stream for this session.
     */
    reattachStream(sessionId) {
        const bg = this._bgStreams.get(sessionId);
        if (!bg || bg.done) return false;

        this.isStreaming = true;
        this._streamingSessionId = sessionId;
        this._abortController = bg.abortCtrl;
        this._setWorkingUI(true);

        // Create a fresh assistant bubble and render accumulated content so far
        const bubbleEl = this.createAssistantBubble();
        if (bg.content) {
            this.renderMarkdown(bubbleEl, bg.content);
            this._addCopyButton(bubbleEl);
        } else {
            bubbleEl.innerHTML = '<span class="working-indicator">Working...</span>';
        }

        // Replay interleaved reasoning + actions in order
        if ((bg.reasoning || bg.actions.length > 0) && this._reasoning.panelEl) {
            this._reasoning.panelEl.classList.remove('hidden');
            this._reasoning.panelEl.open = true;
            // Replay from the interleaved log
            for (const entry of bg.thinkingLog) {
                if (entry.type === 'reasoning') {
                    this._appendReasoning(entry.text);
                } else if (entry.type === 'action') {
                    this._handleAction(entry.data);
                }
            }
        }

        this._twStart(bubbleEl);
        if (bg.content) {
            this._tw.displayed = bg.content;
        }

        // Reattach live chunk handler
        bg.onChunk = (type, delta) => {
            if (type === 'content') {
                this._twPush(delta);
            } else if (type === 'reasoning') {
                if (this._reasoning.panelEl) {
                    this._reasoning.panelEl.classList.remove('hidden');
                    this._reasoning.panelEl.open = true;
                }
                this._appendReasoning(delta);
                this.scrollToBottom();
            } else if (type === 'action') {
                this._handleAction(delta);
            } else if (type === 'error') {
                this._twPush(delta);
            }
        };

        this.forceScrollToBottom();
        return true;
    },

    /**
     * Hard-stop: abort the stream entirely (Stop button).
     */
    resetStreamingUI() {
        const sid = this._streamingSessionId;
        if (sid) {
            const bg = this._bgStreams.get(sid);
            if (bg) {
                bg.onChunk = null;
                bg.abortCtrl.abort();
            }
        } else if (this._abortController) {
            this._abortController.abort();
        }
        this._twFlush();
        this.isStreaming = false;
        this._streamingSessionId = null;
        this._abortController = null;
        this._setWorkingUI(false);
    },

    /**
     * Check if a session has an active background stream.
     */
    hasActiveStream(sessionId) {
        const bg = this._bgStreams.get(sessionId);
        return bg && !bg.done;
    },

    appendMessage(role, content, reasoning, slashCmd) {
        const container = document.getElementById('messages');
        const msgEl = document.createElement('div');
        msgEl.className = `message ${role}`;

        const label = document.createElement('div');
        label.className = 'role-label';
        label.textContent = role === 'user' ? 'You' : 'Assistant';

        msgEl.appendChild(label);

        // Show reasoning panel for assistant messages with reasoning
        if (role === 'assistant' && reasoning) {
            const panel = document.createElement('details');
            panel.className = 'reasoning-panel';
            const summary = document.createElement('summary');
            summary.textContent = 'Thinking (click to expand)';
            panel.appendChild(summary);
            const rContent = document.createElement('div');
            rContent.className = 'reasoning-content';
            this.renderMarkdown(rContent, reasoning);
            panel.appendChild(rContent);
            msgEl.appendChild(panel);
        }

        const bubble = document.createElement('div');
        bubble.className = 'bubble';

        // For user messages with a valid slash command, highlight the tag
        if (role === 'user' && slashCmd) {
            const tagText = `/${slashCmd.kind}:${slashCmd.name}`;
            const rest = content.slice(tagText.length);
            const tag = document.createElement('span');
            tag.className = 'slash-tag-hl';
            tag.textContent = tagText;
            bubble.appendChild(tag);
            if (rest) {
                const textNode = document.createTextNode(rest);
                bubble.appendChild(textNode);
            }
        } else {
            this.renderMarkdown(bubble, content);
        }
        this._addCopyButton(bubble, role === 'assistant');

        msgEl.appendChild(bubble);
        container.appendChild(msgEl);
        this.scrollToBottom();
    },

    createAssistantBubble() {
        const container = document.getElementById('messages');
        const msgEl = document.createElement('div');
        msgEl.className = 'message assistant';

        const label = document.createElement('div');
        label.className = 'role-label';
        label.textContent = 'Assistant';

        const reasoningPanel = document.createElement('details');
        reasoningPanel.className = 'reasoning-panel hidden';

        const reasoningSummary = document.createElement('summary');
        reasoningSummary.textContent = 'Thinking...';
        reasoningPanel.appendChild(reasoningSummary);

        // Single interleaved stream container for reasoning + actions
        const streamContainer = document.createElement('div');
        streamContainer.className = 'thinking-stream';
        reasoningPanel.appendChild(streamContainer);

        this._reasoning.panelEl = reasoningPanel;
        this._reasoning.contentEl = null;  // current reasoning block (created on demand)
        this._reasoning.streamEl = streamContainer;
        this._reasoning.text = '';
        this._reasoning._userScrolledUp = false;

        // Track user scroll in thinking stream
        streamContainer.addEventListener('scroll', () => {
            const dist = streamContainer.scrollHeight - streamContainer.scrollTop - streamContainer.clientHeight;
            this._reasoning._userScrolledUp = dist > 20;
        });

        this._actionLog.listEl = streamContainer;  // actions also go into stream
        this._actionLog.activeItems = new Map();

        const bubble = document.createElement('div');
        bubble.className = 'bubble';

        msgEl.appendChild(label);
        msgEl.appendChild(reasoningPanel);
        msgEl.appendChild(bubble);
        container.appendChild(msgEl);
        return bubble;
    },

    /**
     * Append reasoning text to the interleaved thinking stream.
     * Creates a new reasoning block if the last child is an action, or reuses the current one.
     */
    _appendReasoning(delta) {
        const stream = this._reasoning.streamEl;
        if (!stream) return;

        // Find or create the current reasoning block
        let rBlock = this._reasoning.contentEl;
        if (!rBlock || !stream.lastElementChild || !stream.lastElementChild.classList.contains('reasoning-content')) {
            // Need a new reasoning block (first time, or last child was an action)
            rBlock = document.createElement('div');
            rBlock.className = 'reasoning-content';
            stream.appendChild(rBlock);
            this._reasoning.contentEl = rBlock;
            this._reasoning._blockText = '';
        }

        this._reasoning._blockText = (this._reasoning._blockText || '') + delta;
        this.renderMarkdown(rBlock, this._reasoning._blockText);

        // Auto-scroll thinking stream
        if (!this._reasoning._userScrolledUp) {
            stream.scrollTop = stream.scrollHeight;
        }
    },

    _handleAction(action) {
        const stream = this._reasoning.streamEl;
        if (!stream || !this._reasoning.panelEl) return;
        // Show and open the reasoning/thinking panel
        this._reasoning.panelEl.classList.remove('hidden');
        this._reasoning.panelEl.open = true;

        // After inserting an action, the next reasoning chunk will create a new block
        this._reasoning.contentEl = null;

        if (action.type === 'intent') {
            // Update or create intent item
            let item = stream.querySelector('.action-intent');
            if (!item) {
                item = document.createElement('div');
                item.className = 'action-item action-intent';
                stream.appendChild(item);
            }
            item.innerHTML = `<span class="action-icon">💭</span> ${this._escHtml(action.text)}`;
        } else if (action.type === 'tool_start') {
            const item = document.createElement('div');
            item.className = 'action-item action-tool running';
            const label = action.title || action.name;
            const mcp = action.mcp ? ` <span class="action-mcp">[${this._escHtml(action.mcp)}]</span>` : '';
            let html = `<div class="action-header"><span class="action-icon">\u2699\ufe0f</span> <strong>${this._escHtml(label)}</strong>${mcp} <span class="action-status spinner"></span></div>`;
            if (action.args) {
                html += `<div class="action-detail"><span class="action-detail-label">args:</span> <code>${this._escHtml(action.args)}</code></div>`;
            }
            item.innerHTML = html;
            stream.appendChild(item);
            if (action.id) this._actionLog.activeItems.set(action.id, item);
        } else if (action.type === 'tool_progress') {
            const item = action.id && this._actionLog.activeItems.get(action.id);
            if (item && action.text) {
                let sub = item.querySelector('.action-sub');
                if (!sub) {
                    sub = document.createElement('span');
                    sub.className = 'action-sub';
                    item.appendChild(sub);
                }
                sub.textContent = ` — ${action.text}`;
            }
        } else if (action.type === 'tool_output') {
            const item = action.id && this._actionLog.activeItems.get(action.id);
            if (item && action.text) {
                let sub = item.querySelector('.action-sub');
                if (!sub) {
                    sub = document.createElement('span');
                    sub.className = 'action-sub';
                    item.appendChild(sub);
                }
                // Show last part of partial output
                const text = action.text.length > 80 ? '...' + action.text.slice(-80) : action.text;
                sub.textContent = ` — ${text}`;
            }
        } else if (action.type === 'tool_done') {
            const item = action.id && this._actionLog.activeItems.get(action.id);
            if (item) {
                item.classList.remove('running');
                item.classList.add(action.is_error ? 'error' : 'done');
                const spinner = item.querySelector('.spinner');
                if (spinner) spinner.className = action.is_error ? 'action-status error-mark' : 'action-status done-mark';
                // Show result if available
                if (action.result) {
                    let detail = item.querySelector('.action-result');
                    if (!detail) {
                        detail = document.createElement('div');
                        detail.className = 'action-detail action-result';
                        item.appendChild(detail);
                    }
                    detail.innerHTML = `<span class="action-detail-label">result:</span> <code>${this._escHtml(action.result)}</code>`;
                }
                this._actionLog.activeItems.delete(action.id);
            }
        } else if (action.type === 'skill') {
            const item = document.createElement('div');
            item.className = 'action-item action-skill';
            item.innerHTML = `<span class="action-icon">🔧</span> Skill: <strong>${this._escHtml(action.name)}</strong>`;
            stream.appendChild(item);
        } else if (action.type === 'subagent_start') {
            const item = document.createElement('div');
            item.className = 'action-item action-subagent running';
            item.innerHTML = `<span class="action-icon">🤖</span> Sub-agent: <strong>${this._escHtml(action.name)}</strong> <span class="action-status spinner"></span>`;
            stream.appendChild(item);
        } else if (action.type === 'subagent_done') {
            // Mark last running subagent as done
            const running = stream.querySelector('.action-subagent.running');
            if (running) {
                running.classList.remove('running');
                running.classList.add('done');
                const spinner = running.querySelector('.spinner');
                if (spinner) spinner.className = 'action-status done-mark';
            }
        }
        // Auto-scroll thinking stream
        if (!this._reasoning._userScrolledUp && stream) {
            stream.scrollTop = stream.scrollHeight;
        }
        this.scrollToBottom();
    },

    _escHtml(str) {
        const d = document.createElement('div');
        d.textContent = str;
        return d.innerHTML;
    },

    renderMarkdown(el, content) {
        if (typeof marked !== 'undefined') {
            const existingCopyBtn = el.querySelector(':scope > .bubble-copy-btn, :scope > .bubble-btn-group');
            if (existingCopyBtn) existingCopyBtn.remove();

            el.innerHTML = marked.parse(content);

            if (existingCopyBtn) el.appendChild(existingCopyBtn);

            if (typeof hljs !== 'undefined') {
                el.querySelectorAll('pre code').forEach(block => {
                    hljs.highlightElement(block);
                });
            }

            // Render Mermaid diagrams
            if (typeof mermaid !== 'undefined') {
                el.querySelectorAll('pre code.language-mermaid').forEach(code => {
                    const pre = code.parentElement;
                    const src = code.textContent;
                    const wrapper = document.createElement('div');
                    wrapper.className = 'mermaid-wrapper';
                    const diagram = document.createElement('div');
                    diagram.className = 'mermaid';
                    diagram.textContent = src;
                    wrapper.appendChild(diagram);
                    // Fullscreen button
                    const fsBtn = document.createElement('button');
                    fsBtn.className = 'mermaid-fullscreen-btn';
                    fsBtn.title = 'Fullscreen';
                    fsBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
                    fsBtn.addEventListener('click', () => this._openMermaidFullscreen(diagram));
                    wrapper.appendChild(fsBtn);
                    pre.replaceWith(wrapper);
                });
                const mermaidEls = el.querySelectorAll('.mermaid');
                if (mermaidEls.length > 0) {
                    mermaid.run({ nodes: mermaidEls }).catch(() => {});
                }
            }

            el.querySelectorAll('pre').forEach(pre => {
                if (pre.querySelector('.code-copy-btn')) return;
                const btn = document.createElement('button');
                btn.className = 'code-copy-btn';
                btn.title = 'Copy code';
                btn.innerHTML = this._copyIcon();
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const code = pre.querySelector('code');
                    const text = code ? code.textContent : pre.textContent;
                    this._copyToClipboard(text, btn);
                });
                pre.appendChild(btn);
            });
        } else {
            el.textContent = content;
        }
    },

    _copyIcon() {
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    },

    _openMermaidFullscreen(diagramEl) {
        const svgEl = diagramEl.querySelector('svg');
        if (!svgEl) return;

        const overlay = document.createElement('div');
        overlay.className = 'mermaid-overlay';

        // --- Toolbar ---
        const toolbar = document.createElement('div');
        toolbar.className = 'mermaid-overlay-toolbar';

        let scale = 1, tx = 0, ty = 0;
        const scaleLabel = document.createElement('span');
        scaleLabel.className = 'mermaid-overlay-scale';
        scaleLabel.textContent = '100%';

        const makeBtn = (text, title, fn) => {
            const b = document.createElement('button');
            b.className = 'mermaid-overlay-btn';
            b.title = title;
            b.textContent = text;
            b.addEventListener('click', fn);
            return b;
        };

        const doClose = () => { cleanup(); overlay.remove(); };

        toolbar.appendChild(makeBtn('−', 'Zoom out', () => { scale = Math.max(0.2, +(scale - 0.2).toFixed(1)); applyView(); }));
        toolbar.appendChild(makeBtn('+', 'Zoom in', () => { scale = Math.min(5, +(scale + 0.2).toFixed(1)); applyView(); }));
        toolbar.appendChild(makeBtn('↺', 'Reset', () => { scale = 1; tx = 0; ty = 0; applyView(); }));
        toolbar.appendChild(scaleLabel);
        toolbar.appendChild(makeBtn('⤓', 'Download SVG', () => this._downloadMermaidPng(innerSvg, baseW, baseH)));
        toolbar.appendChild(makeBtn('✕', 'Close', doClose));
        overlay.appendChild(toolbar);

        // --- Viewport & Content ---
        const viewport = document.createElement('div');
        viewport.className = 'mermaid-overlay-viewport';
        const container = document.createElement('div');
        container.className = 'mermaid-overlay-content';
        // Clone the SVG
        const innerSvg = svgEl.cloneNode(true);
        // Remove max-width/width/height styles that interfere with sizing
        innerSvg.style.maxWidth = 'none';
        innerSvg.style.width = '';
        innerSvg.style.height = '';
        container.appendChild(innerSvg);
        viewport.appendChild(container);
        overlay.appendChild(viewport);

        // Append to DOM first so we can measure
        document.body.appendChild(overlay);

        // Read base dimensions from viewBox, or from rendered size
        let baseW = 0, baseH = 0;
        const vb = innerSvg.getAttribute('viewBox');
        if (vb) {
            const parts = vb.split(/[\s,]+/).map(Number);
            if (parts.length >= 4) { baseW = parts[2]; baseH = parts[3]; }
        }
        if (!baseW || !baseH) {
            const r = innerSvg.getBoundingClientRect();
            baseW = r.width || 800;
            baseH = r.height || 600;
        }
        // Ensure viewBox is set
        if (!vb && baseW && baseH) {
            innerSvg.setAttribute('viewBox', `0 0 ${baseW} ${baseH}`);
        }

        // --- Apply view: resize SVG + translate ---
        const applyView = () => {
            scaleLabel.textContent = Math.round(scale * 100) + '%';
            innerSvg.setAttribute('width', String(baseW * scale));
            innerSvg.setAttribute('height', String(baseH * scale));
            container.style.transform = `translate(${tx}px, ${ty}px)`;
        };
        applyView();

        // --- Drag to pan ---
        let isDragging = false, dragStartX = 0, dragStartY = 0, dragMoved = false;

        viewport.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            isDragging = true;
            dragMoved = false;
            dragStartX = e.clientX - tx;
            dragStartY = e.clientY - ty;
            viewport.style.cursor = 'grabbing';
            e.preventDefault();
        });
        const onMouseMove = (e) => {
            if (!isDragging) return;
            dragMoved = true;
            tx = e.clientX - dragStartX;
            ty = e.clientY - dragStartY;
            container.style.transform = `translate(${tx}px, ${ty}px)`;
        };
        const onMouseUp = () => {
            if (isDragging) {
                isDragging = false;
                viewport.style.cursor = 'grab';
            }
        };
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);

        // --- Scroll wheel zoom centered on viewport center ---
        viewport.addEventListener('wheel', (e) => {
            e.preventDefault();
            const step = e.deltaY > 0 ? -0.1 : 0.1;
            const newScale = Math.max(0.2, Math.min(5, +(scale + step).toFixed(1)));
            if (newScale === scale) return;
            const ratio = newScale / scale;
            const rect = viewport.getBoundingClientRect();
            const cx = rect.width / 2;
            const cy = rect.height / 2;
            tx = cx - ratio * (cx - tx);
            ty = cy - ratio * (cy - ty);
            scale = newScale;
            applyView();
        }, { passive: false });

        // --- Close on backdrop click (not after drag) ---
        overlay.addEventListener('click', (e) => {
            if (dragMoved) { dragMoved = false; return; }
            if (e.target === overlay || e.target === viewport) doClose();
        });

        // --- Close on Escape ---
        const onKey = (e) => { if (e.key === 'Escape') doClose(); };
        document.addEventListener('keydown', onKey);

        const cleanup = () => {
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            document.removeEventListener('keydown', onKey);
        };
    },

    _downloadMermaidPng(svgNode, w, h) {
        // Download as SVG — preserves all foreignObject/HTML text and styles
        const clone = svgNode.cloneNode(true);
        clone.setAttribute('width', String(w));
        clone.setAttribute('height', String(h));
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        // Inline computed styles for standalone rendering
        const styles = document.querySelectorAll('style');
        let cssText = '';
        styles.forEach(s => { cssText += s.textContent + '\n'; });
        if (cssText) {
            const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
            styleEl.textContent = cssText;
            clone.insertBefore(styleEl, clone.firstChild);
        }
        // Add white background rect
        const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bg.setAttribute('width', '100%');
        bg.setAttribute('height', '100%');
        bg.setAttribute('fill', '#ffffff');
        clone.insertBefore(bg, clone.firstChild);

        const svgData = new XMLSerializer().serializeToString(clone);
        const blob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        this._triggerDownload(url, 'diagram.svg');
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    _triggerDownload(href, filename) {
        const a = document.createElement('a');
        a.download = filename;
        a.href = href;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    },

    _checkIcon() {
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    },

    _copyToClipboard(text, btn) {
        const originalHTML = btn.innerHTML;
        const showSuccess = () => {
            btn.innerHTML = this._checkIcon();
            btn.classList.add('copied');
            setTimeout(() => {
                btn.innerHTML = originalHTML;
                btn.classList.remove('copied');
            }, 1500);
        };

        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(showSuccess).catch(() => {
                this._fallbackCopy(text);
                showSuccess();
            });
        } else {
            this._fallbackCopy(text);
            showSuccess();
        }
    },

    _fallbackCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
    },

    _addCopyButton(bubble, includeDownload = true) {
        // Create button group container
        const group = document.createElement('div');
        group.className = includeDownload ? 'bubble-btn-group' : 'bubble-copy-btn';

        // Copy button
        const copyBtn = document.createElement('button');
        copyBtn.className = 'bubble-action-btn';
        copyBtn.title = 'Copy message';
        copyBtn.innerHTML = this._copyIcon();
        copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const clone = bubble.cloneNode(true);
            clone.querySelectorAll('.bubble-btn-group, .bubble-copy-btn, .code-copy-btn').forEach(b => b.remove());
            const text = clone.innerText.trim();
            this._copyToClipboard(text, copyBtn);
        });
        group.appendChild(copyBtn);

        if (includeDownload) {
            // Download Markdown button
            const mdBtn = document.createElement('button');
            mdBtn.className = 'bubble-action-btn';
            mdBtn.title = 'Download as Markdown';
            mdBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
            mdBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._downloadBubbleAs(bubble, 'markdown');
            });
            group.appendChild(mdBtn);

            // Download HTML button
            const htmlBtn = document.createElement('button');
            htmlBtn.className = 'bubble-action-btn';
            htmlBtn.title = 'Download as HTML';
            htmlBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
            htmlBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._downloadBubbleAs(bubble, 'html');
            });
            group.appendChild(htmlBtn);
        }

        bubble.appendChild(group);
    },

    _downloadBubbleAs(bubble, format) {
        const clone = bubble.cloneNode(true);
        clone.querySelectorAll('.bubble-btn-group, .code-copy-btn').forEach(b => b.remove());

        if (format === 'markdown') {
            // Extract raw markdown from the displayed text
            // Use a simple HTML-to-text approach preserving code blocks
            const text = this._htmlToMarkdown(clone);
            const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            this._triggerDownload(url, 'response.md');
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } else {
            // HTML export — include rendered content with styles
            const mermaidSvgs = clone.querySelectorAll('.mermaid svg');
            // Inline mermaid SVGs
            mermaidSvgs.forEach(svg => {
                svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
            });

            const html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Response</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 800px; margin: 40px auto; padding: 0 20px; color: #24292e; line-height: 1.6; }
pre { background: #f6f8fa; padding: 12px; border-radius: 6px; overflow-x: auto; border: 1px solid #d0d7de; }
code { background: #eff1f3; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 8px 0; }
th, td { border: 1px solid #d0d7de; padding: 8px 12px; text-align: left; }
th { background: #f6f8fa; }
blockquote { border-left: 3px solid #d0d7de; margin: 8px 0; padding: 4px 16px; color: #586069; }
img, svg { max-width: 100%; height: auto; }
.mermaid { text-align: center; margin: 12px 0; }
hr { display: none; }
</style>
</head><body>
${clone.innerHTML}
</body></html>`;
            const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            this._triggerDownload(url, 'response.html');
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    },

    _htmlToMarkdown(el) {
        // Simple conversion: get the text content but try to preserve code blocks
        // For a more accurate approach, we'd reverse-parse the HTML
        // Here we use a pragmatic approach
        let md = '';
        const walk = (node) => {
            if (node.nodeType === Node.TEXT_NODE) {
                md += node.textContent;
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const tag = node.tagName.toLowerCase();
            if (tag === 'pre') {
                const code = node.querySelector('code');
                const lang = code ? (code.className.match(/language-(\S+)/)?.[1] || '') : '';
                const text = code ? code.textContent : node.textContent;
                md += '\n```' + lang + '\n' + text + '\n```\n';
                return;
            }
            if (tag === 'br') { md += '\n'; return; }
            if (tag === 'p') { md += '\n\n'; }
            if (tag === 'h1') { md += '\n\n# '; }
            if (tag === 'h2') { md += '\n\n## '; }
            if (tag === 'h3') { md += '\n\n### '; }
            if (tag === 'h4') { md += '\n\n#### '; }
            if (tag === 'li') { md += '\n- '; }
            if (tag === 'blockquote') { md += '\n> '; }
            if (tag === 'strong' || tag === 'b') { md += '**'; }
            if (tag === 'em' || tag === 'i') { md += '*'; }
            if (tag === 'code') { md += '`'; }

            for (const child of node.childNodes) walk(child);

            if (tag === 'strong' || tag === 'b') { md += '**'; }
            if (tag === 'em' || tag === 'i') { md += '*'; }
            if (tag === 'code') { md += '`'; }
            if (tag === 'p' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') { md += '\n'; }
        };
        walk(el);
        return md.trim() + '\n';
    },

    stopStreaming() {
        const sid = this._streamingSessionId;
        this.resetStreamingUI();

        // Finalize thinking panel: collapse and update summary
        if (this._reasoning.panelEl) {
            const hasReasoning = !!this._reasoning.text;
            const hasActions = this._actionLog.listEl && this._actionLog.listEl.children.length > 0;
            if (hasReasoning || hasActions) {
                this._reasoning.panelEl.open = false;
                const summary = this._reasoning.panelEl.querySelector('summary');
                if (summary) summary.textContent = 'Thinking (stopped — click to expand)';
            }
        }

        // Mark any still-running action items as done
        if (this._actionLog.activeItems.size > 0) {
            for (const [, item] of this._actionLog.activeItems) {
                item.classList.remove('running');
                item.classList.add('done');
                const spinner = item.querySelector('.spinner');
                if (spinner) spinner.className = 'action-status done-mark';
            }
            this._actionLog.activeItems.clear();
        }

        // Update session dot (stream just ended)
        if (sid) SessionManager._updateDot(sid);
    },

    clearMessages() {
        document.getElementById('messages').innerHTML = '';
    },

    scrollToBottom() {
        if (this._userScrolledUp) return;
        const container = document.getElementById('messages');
        container.scrollTop = container.scrollHeight;
    },

    forceScrollToBottom() {
        this._userScrolledUp = false;
        const container = document.getElementById('messages');
        container.scrollTop = container.scrollHeight;
    },

    initScrollTracking() {
        const container = document.getElementById('messages');
        container.addEventListener('scroll', () => {
            const distanceFromBottom =
                container.scrollHeight - container.scrollTop - container.clientHeight;
            this._userScrolledUp = distanceFromBottom > 30;
        });
    },
};
