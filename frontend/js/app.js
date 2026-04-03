/**
 * Main app logic — initializes modules, binds events, and coordinates routing.
 */

document.addEventListener('DOMContentLoaded', async () => {
    // Load available models and agents from server config
    await Promise.all([
        _loadModels(),
        _loadAgents(),
    ]);

    // Initialize: load sessions and create a default one if none exists
    await SessionManager.loadSessions();
    if (!SessionManager.currentSessionId) {
        await SessionManager.createSession();
    }

    // Initialize smart auto-scroll tracking on the messages container.
    ChatModule.initScrollTracking();

    // Bind "New Chat" button — creates session without agent
    document.getElementById('btn-new-session').addEventListener('click', () => {
        SessionManager.createSession();
    });

    // Bind agent dropdown toggle
    const agentDropdownBtn = document.getElementById('btn-agent-dropdown');
    const agentMenu = document.getElementById('agent-menu');

    agentDropdownBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        agentMenu.classList.toggle('hidden');
    });

    // Close agent menu on outside click
    document.addEventListener('click', () => {
        agentMenu.classList.add('hidden');
    });
    agentMenu.addEventListener('click', (e) => e.stopPropagation());

    // Bind model selector change
    document.getElementById('model-selector').addEventListener('change', async (e) => {
        const model = e.target.value;
        const sid = SessionManager.currentSessionId;
        if (!sid) return;
        try {
            await fetch(`/api/config/sessions/${sid}/model`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model }),
            });
        } catch (err) {
            console.error('Failed to update model:', err);
        }
    });

    // Bind send button
    document.getElementById('btn-send').addEventListener('click', () => {
        const input = document.getElementById('user-input');
        ChatModule.sendMessage(input.value);
    });

    // Bind stop button
    document.getElementById('btn-stop').addEventListener('click', () => {
        ChatModule.stopStreaming();
    });

    // ---- Send mode split button ----
    let sendMode = 'enter'; // 'enter' or 'ctrl-enter'
    const sendModeBtn = document.getElementById('btn-send-mode');
    const sendModeMenu = document.getElementById('send-mode-menu');

    sendModeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sendModeMenu.classList.toggle('hidden');
    });

    document.addEventListener('click', () => {
        sendModeMenu.classList.add('hidden');
    });
    sendModeMenu.addEventListener('click', (e) => e.stopPropagation());

    sendModeMenu.querySelectorAll('.send-mode-item').forEach(item => {
        item.addEventListener('click', () => {
            sendMode = item.dataset.mode;
            sendModeMenu.querySelectorAll('.send-mode-item').forEach(i => i.classList.remove('active'));
            item.classList.add('active');
            sendModeMenu.classList.add('hidden');
            userInput.placeholder = sendMode === 'ctrl-enter'
                ? 'Type your message... (Ctrl+Enter to send)'
                : 'Type your message... (Enter to send)';
        });
    });

    const userInput = document.getElementById('user-input');

    // Track CJK IME composition state.
    let isComposing = false;
    userInput.addEventListener('compositionstart', () => { isComposing = true; });
    userInput.addEventListener('compositionend', () => {
        isComposing = false;
        autoResize(userInput);
    });

    // Key binding based on send mode
    userInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && !isComposing) {
            // Don't send when slash menu is open — let it handle Enter
            if (typeof SlashMenu !== 'undefined' && SlashMenu._isOpen) return;
            if (sendMode === 'ctrl-enter') {
                if (e.ctrlKey) {
                    e.preventDefault();
                    document.getElementById('btn-send').click();
                }
            } else {
                if (!e.shiftKey) {
                    e.preventDefault();
                    document.getElementById('btn-send').click();
                }
            }
        }
    });

    // Auto-resize textarea
    function autoResize(el) {
        el.style.height = 'auto';
        el.style.height = Math.min(el.scrollHeight, 420) + 'px';
    }

    userInput.addEventListener('input', function () {
        if (!isComposing) {
            autoResize(this);
        }
        SlashMenu.onInput(this);
    });

    // Sync highlight overlay scroll with textarea
    userInput.addEventListener('scroll', function () {
        const hl = document.getElementById('input-highlight');
        if (hl) hl.scrollTop = this.scrollTop;
    });

    // Initialize slash menu
    SlashMenu.init(userInput);
});

// ---- Model loading ----

async function _loadModels() {
    try {
        const resp = await fetch('/api/config/models');
        const data = await resp.json();
        const selector = document.getElementById('model-selector');
        selector.innerHTML = '';
        for (const m of data.models || []) {
            const opt = document.createElement('option');
            // Support both {id, name} objects and plain strings
            const id = typeof m === 'object' ? m.id : m;
            const name = typeof m === 'object' ? (m.name || m.id) : m;
            opt.value = id;
            opt.textContent = name;
            if (id === data.default) opt.selected = true;
            selector.appendChild(opt);
        }
    } catch (err) {
        console.error('Failed to load models:', err);
    }
}

// ---- Agent loading ----

let _availableAgents = [];

async function _loadAgents() {
    try {
        const resp = await fetch('/api/config/agents');
        const data = await resp.json();
        _availableAgents = data.agents || [];
    } catch (err) {
        console.error('Failed to load agents:', err);
        _availableAgents = [];
    }

    const btn = document.getElementById('btn-agent-dropdown');
    const menu = document.getElementById('agent-menu');
    const row = document.querySelector('.new-chat-row');

    if (_availableAgents.length === 0) {
        btn.classList.add('hidden');
        row.classList.remove('has-agents');
        return;
    }
    btn.classList.remove('hidden');
    row.classList.add('has-agents');

    // Populate agent menu
    menu.innerHTML = '';
    for (const agent of _availableAgents) {
        const item = document.createElement('div');
        item.className = 'agent-menu-item';
        item.innerHTML = `<strong>Agent: ${agent.name}</strong>${agent.description ? '<br><small>' + agent.description + '</small>' : ''}`;
        item.addEventListener('click', () => {
            menu.classList.add('hidden');
            SessionManager.createSession('New Chat', agent.name);
        });
        menu.appendChild(item);
    }
}

// ---- Slash Command Menu ----

const SlashMenu = {
    _menuEl: null,
    _inputEl: null,
    _items: [],      // all loaded items
    _filtered: [],   // currently shown
    _activeIdx: -1,
    _loaded: false,
    _isOpen: false,

    init(inputEl) {
        this._menuEl = document.getElementById('slash-menu');
        this._inputEl = inputEl;

        // Arrow key navigation & selection
        inputEl.addEventListener('keydown', (e) => {
            if (!this._isOpen) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                this._activeIdx = Math.min(this._activeIdx + 1, this._filtered.length - 1);
                this._highlightItem();
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                this._activeIdx = Math.max(this._activeIdx - 1, 0);
                this._highlightItem();
            } else if (e.key === 'Enter' && this._activeIdx >= 0) {
                e.preventDefault();
                e.stopImmediatePropagation(); // prevent send handler from firing
                this._selectItem(this._filtered[this._activeIdx]);
            } else if (e.key === 'Escape') {
                e.stopImmediatePropagation();
                this.hide();
            }
        });

        // Atomic delete: Backspace/Delete within the /tag removes the whole tag
        inputEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Backspace' && e.key !== 'Delete') return;
            const tagLen = this._getTagLength(inputEl.value);
            if (tagLen <= 0) return;
            const pos = inputEl.selectionStart;
            const posEnd = inputEl.selectionEnd;
            // Check if cursor (or any part of selection) touches the tag region [0 .. tagLen]
            // tagLen includes the trailing space after the tag
            const inTag = (e.key === 'Backspace') ? (pos > 0 && pos <= tagLen) : (pos < tagLen);
            const selOverlaps = (posEnd !== pos) && (pos < tagLen);
            if (inTag || selOverlaps) {
                e.preventDefault();
                const rest = inputEl.value.slice(tagLen);
                inputEl.value = rest;
                inputEl.selectionStart = inputEl.selectionEnd = 0;
                inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            }
        });

        // Close when clicking outside
        document.addEventListener('click', (e) => {
            if (!this._menuEl.contains(e.target) && e.target !== inputEl) {
                this.hide();
            }
        });
    },

    async _ensureLoaded() {
        if (this._loaded) return;
        try {
            const resp = await fetch('/api/config/slash-commands');
            const data = await resp.json();
            this._items = [];
            for (const item of (data.instructions || [])) {
                this._items.push({ kind: 'instruction', icon: '📋', ...item });
            }
            for (const item of (data.prompts || [])) {
                this._items.push({ kind: 'prompt', icon: '💬', ...item });
            }
            for (const item of (data.skills || [])) {
                this._items.push({ kind: 'skill', icon: '⚡', ...item });
            }
        } catch (err) {
            console.error('Failed to load slash commands:', err);
        }
        this._loaded = true;
    },

    /**
     * Extract the /command token from the beginning of the input value.
     * Returns null if no slash command token is present.
     */
    _parseSlashToken(val) {
        const m = val.match(/^\/(\S+)/);
        return m ? m[1] : null;
    },

    async onInput(inputEl) {
        const val = inputEl.value;
        // Only show menu when input is ONLY a partial slash command (no space yet = still selecting)
        // If the user already selected (has /name followed by space or more text), don't show menu
        if (val.startsWith('/') && !val.includes(' ') && val.length < 60) {
            const query = val.slice(1).toLowerCase();
            await this._ensureLoaded();
            this._filtered = this._items.filter(item =>
                item.kind.includes(query) || item.name.toLowerCase().includes(query)
            );
            if (this._filtered.length > 0) {
                this._activeIdx = 0;
                this._render();
                this._menuEl.classList.remove('hidden');
                this._isOpen = true;
                this._updateHighlight(inputEl);
                return;
            }
        }
        this.hide();
        this._updateHighlight(inputEl);
    },

    _render() {
        this._menuEl.innerHTML = '';
        this._filtered.forEach((item, idx) => {
            const el = document.createElement('div');
            el.className = 'slash-menu-item' + (idx === this._activeIdx ? ' active' : '');
            el.innerHTML = `<span class="slash-icon">${item.icon}</span>
                <span class="slash-kind">${item.kind}</span>
                <span class="slash-name">${item.name}</span>
                <span class="slash-desc">${item.description || ''}</span>`;
            el.addEventListener('mouseenter', () => {
                this._activeIdx = idx;
                this._highlightItem();
            });
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                this._selectItem(item);
            });
            this._menuEl.appendChild(el);
        });
    },

    _highlightItem() {
        this._menuEl.querySelectorAll('.slash-menu-item').forEach((el, i) => {
            el.classList.toggle('active', i === this._activeIdx);
        });
        // Scroll active item into view
        const active = this._menuEl.querySelector('.slash-menu-item.active');
        if (active) active.scrollIntoView({ block: 'nearest' });
    },

    _selectItem(item) {
        this.hide();
        // Insert /kind:name into the text input, user can type after it
        const tag = `/${item.kind}:${item.name} `;
        this._inputEl.value = tag;
        this._inputEl.focus();
        // Position cursor at end
        this._inputEl.selectionStart = this._inputEl.selectionEnd = tag.length;
        // Trigger input event so highlight overlay updates
        this._inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    },

    /**
     * Check if a /kind:name token refers to a loaded slash command item.
     */
    isValidCommand(kind, name) {
        return this._items.some(item => item.kind === kind && item.name === name);
    },

    /**
     * Extract slash command from message text.
     * Returns { kind, name, rest } if found and valid, or null.
     */
    extractCommand(message) {
        const m = message.match(/^\/(instruction|prompt|skill):(\S+)\s*([\s\S]*)$/);
        if (!m) return null;
        if (!this.isValidCommand(m[1], m[2])) return null;
        return { kind: m[1], name: m[2], rest: m[3] };
    },

    /**
     * Update the highlight overlay behind the textarea.
     * Shows the /kind:name token with a highlight background when valid.
     */
    _updateHighlight(inputEl) {
        const overlay = document.getElementById('input-highlight');
        if (!overlay) return;
        const val = inputEl.value;
        const m = val.match(/^\/(instruction|prompt|skill):(\S+)/);
        if (m && this._loaded && this.isValidCommand(m[1], m[2])) {
            const tag = m[0];
            const rest = val.slice(tag.length);
            overlay.innerHTML = '<mark class="slash-tag-hl">' + this._esc(tag) + '</mark>' + this._esc(rest) + '\n';
        } else {
            overlay.textContent = val + '\n';
        }
    },

    _esc(str) {
        return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },

    /**
     * Return the length of a valid /kind:name tag at the start of val (including trailing space).
     * Returns 0 if no valid tag is present.
     */
    _getTagLength(val) {
        const m = val.match(/^\/(instruction|prompt|skill):(\S+)( ?)/);
        if (!m) return 0;
        if (!this._loaded || !this.isValidCommand(m[1], m[2])) return 0;
        return m[0].length;
    },

    hide() {
        if (this._menuEl) this._menuEl.classList.add('hidden');
        this._isOpen = false;
        this._activeIdx = -1;
    },
};
