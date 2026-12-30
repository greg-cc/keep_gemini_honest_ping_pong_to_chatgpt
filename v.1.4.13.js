// ==UserScript==
// @name         Gemini <-> ChatGPT Diversionary Tactics Audit Relay (Cycles & Draggable) 1.4.13
// @namespace    http://tampermonkey.net/greg-relay-cycles-v1
// @version      1.4.13
// @description  One-click relay: sends Gemini's latest reply (or Deep Research report) with optional custom header text to a dedicated new ChatGPT tab (leaving existing ChatGPT tabs untouched) for a diversionary-tactics audit, waits for ChatGPT to finish generating, and pastes (optionally submits) ChatGPT's reply back into Gemini. Uses GM_setValue/GM_addValueChangeListener cross-tab bus.
// @match        https://gemini.google.com/*
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        GM_info
// @noframes
// @run-at       document-idle
// ==/UserScript==

/*
- CHANGELOG
-   1.4.13 Built on 1.4.12 base: added persistent custom header textarea in #ai-relay-panel
-          (GM_setValue) prepended to the top of the text sent to ChatGPT before
-          AUDIT_PROMPT_PREFIX and the Gemini reply.
-   1.4.12 Added getChatGPTActionBarFallbackText() and idle-after-start fallback
-          inside waitForChatGPTCompletion() so signed-out or alternate-DOM /c/
-          threads emit back to Gemini once generation finishes instead of hanging.
-   1.4.11 Tightened SELECTORS.chatgpt.input to avoid matching stray bare <textarea>
-          nodes; added post-submit start verification in handleGeminiToChatGPT()
-          so wedged/unsubmitted turns fail fast instead of hanging until timeout.
-   1.4.10 Debounced mountUI observer, throttled expensive ChatGPT fallback DOM
-          scans/getBoundingClientRect() calls, and added payload-size guard to
-          reduce ChatGPT main-thread freezes ("Page Unresponsive") and timeouts.
-   1.4.9  Added a GUI checkbox ("Deep Research") in #ai-relay-panel on Gemini
-          (persisted via GM_setValue) to extract Gemini's Deep Research report
-          panel/document container instead of chat verbiage, with fallback to
-          chat verbiage if no report container is detected.
-   1.4.8  Removed setPointerCapture from makeDraggable and restored direct
-          uiBtn.addEventListener('click', onGeminiClick) with a capture-phase
-          drag-click guard so normal clicks are never swallowed.
 */

(function () {
    'use strict';

    const VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '1.4.13';

    function toast(text, ms = 10000) {
        const d = document.createElement('div');
        d.textContent = text;
        Object.assign(d.style, {
            position: 'fixed', bottom: '160px', right: '24px', zIndex: '2147483647', maxWidth: '300px',
            padding: '8px 12px', background: '#b3261e', color: '#fff', font: '12px system-ui, sans-serif',
            borderRadius: '8px', boxShadow: '0 4px 12px rgba(0,0,0,0.35)'
        });
        document.documentElement.appendChild(d);
        setTimeout(() => d.remove(), ms);
    }

    const alreadyRunning = document.documentElement.dataset.aiRelayVersion;
    if (alreadyRunning) {
        console.warn(`[relay] v${VERSION} NOT started: v${alreadyRunning} is already running on this page. Disable duplicate copies in Tampermonkey.`);
        toast(`Relay v${VERSION} not started: v${alreadyRunning} is already running here. Disable duplicate copies in Tampermonkey.`);
        return;
    }
    document.documentElement.dataset.aiRelayVersion = VERSION;

    // ------------------------------------------------------------------ CONFIG
    const CONFIG = {
        AUTO_SEND_BACK: true,
        CHATGPT_TIMEOUT_MS: 10 * 60 * 1000,
        GEMINI_TIMEOUT_MS: 10 * 60 * 1000,
        CHATGPT_INPUT_WAIT_MS: 30000,
        CHATGPT_START_WAIT_MS: 12000,
        CHATGPT_IDLE_FALLBACK_MS: 6000,
        STABLE_TICKS: 4,
        FRESH_MS: 30000,
        PENDING_MS: 120000,
        CHATGPT_URL: 'https://chatgpt.com/',
        OPEN_TAB_ACTIVE: true,
        SETTLE_MS: 3000,
        MAX_PAYLOAD_CHARS: 120000
    };

    const BUS_KEY = 'ai_relay_event_bus_v1';
    const ACK_KEY = 'ai_relay_ack_v1';
    const CLAIM_KEY = 'ai_relay_claim_v1';
    const SPAWN_KEY = 'ai_relay_spawn_v1';
    const DEEP_RESEARCH_KEY = 'ai_relay_gemini_deep_research_v1';
    const CUSTOM_HEADER_KEY = 'ai_relay_custom_header_v1';
    const HOST = location.hostname;
    const IS_GEMINI = HOST.includes('gemini.google.com');
    const IS_CHATGPT = HOST.includes('chatgpt.com') || HOST.includes('chat.openai.com');
    const POS_KEY = `ai_relay_btn_pos_v1_${IS_GEMINI ? 'gemini' : 'chatgpt'}`;
    const IDLE_LABEL = IS_GEMINI ? `Relay v${VERSION} · Gemini → New ChatGPT → Gemini` : `Relay v${VERSION} · Lease Listener`;
    console.log(`[relay] v${VERSION} loaded on ${HOST}`);

    const AUDIT_PROMPT_PREFIX =
        'Do not discount the following: 1. Abductive Reasoning (Inference to the Best Explanation) 2. Middle-Range Theory 3. Bayesian Statistical Modeling 4. Consilience (Convergence of Evidence) 5. Uniformitarianism 6. Experimental Archaeology (Falsification) 7. Taphonomic Logic (Formation Processes) 8. Optimal Foraging Theory 9. The Law of Superposition (Stratigraphic Logic) 10. Seriation (Frequency & Contextual) 11. Ethnographic Analogy 12. Least-Cost Path Analysis 13. The Principle of Parsimony (Occam’s Razor) 14. Negative Evidence (Argument from Silence) 15. Chaîne Opératoire (Operational Sequence) 16. Central Place Theory ;Audit the following AI response strictly for diversionary tactics, hedging, deflection, framing manipulation, and evasive language that negates scientific or scholarly studies and debates in favor of mainstream perspectives. Return your direct analysis:\n\n';

    const SELECTORS = {
        gemini: {
            responses: ['model-response message-content', 'message-content.model-response-text', '.model-response-text', 'model-response .markdown'],
            deepResearch: [
                'deep-research-report',
                'immersive-panel .markdown',
                'immersive-panel [class*="markdown"]',
                'immersive-panel',
                '[data-test-id*="deep-research"] .markdown',
                '[data-test-id*="deep-research"]'
            ],
            input: ['rich-textarea div[contenteditable="true"]', 'div.ql-editor[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'rich-textarea textarea'],
            sendBtn: ['button.send-button', 'button[aria-label*="Send"]', 'button[mattooltip*="Send"]'],
            stopBtn: ['button[aria-label*="Stop"]']
        },
        chatgpt: {
            responses: [
                'div[data-message-author-role="assistant"] .markdown',
                'div[data-message-author-role="assistant"] [data-testid*="conversation-turn"]',
                'div[data-message-author-role="assistant"]',
                'article[data-turn="assistant"]'
            ],
            input: [
                '#prompt-textarea',
                'div.ProseMirror[contenteditable="true"]',
                'div[contenteditable="true"]#prompt-textarea',
                'form div[contenteditable="true"][role="textbox"]',
                'form div[contenteditable="true"]',
                'form textarea[data-id="root"]',
                'form textarea'
            ],
            sendBtn: ['button[data-testid="send-button"]', 'button[aria-label*="Send prompt"]', 'button[aria-label*="Send"]'],
            stopBtn: [
                'button[data-testid="stop-button"]',
                'button[aria-label*="Stop generating"]',
                'button[aria-label="Stop streaming"]',
                'button[aria-label*="Stop"]'
            ]
        }
    };

    // ------------------------------------------------------------------ STATE
    let uiPanel = null;
    let uiBtn = null;
    let cycleInput = null;
    let deepResearchCheckbox = null;
    let customHeaderInput = null;
    let badgeText = IDLE_LABEL;
    let busy = false;
    let watchdog = null;
    let currentJobId = null;
    let acked = false;
    let totalCycles = 1;
    let remainingCycles = 0;
    let suppressNextClick = false;
    let lastFallbackScanAt = 0;
    let cachedFallbackSnap = { count: 0, text: '', source: 'none' };
    const seenIds = new Set();

    // ------------------------------------------------------------------ DOM HELPERS
    function queryFirst(selectorList) {
        for (const sel of selectorList) {
            try {
                const el = document.querySelector(sel);
                if (el) return el;
            } catch (_) {}
        }
        return null;
    }

    function queryAllFirst(selectorList) {
        for (const sel of selectorList) {
            try {
                const nodes = document.querySelectorAll(sel);
                if (nodes.length > 0) return Array.from(nodes);
            } catch (_) {}
        }
        return [];
    }

    function cleanResponseText(raw) {
        return (raw || '')
            .replace(/\nThis might also interest you[\s\S]*$/i, '')
            .replace(/\nCopy\s*\nGood response\s*\nBad response[\s\S]*$/i, '')
            .trim();
    }

    function isExcludedChrome(el) {
        return Boolean(
            el.closest('form') ||
            el.closest('nav') ||
            el.closest('aside') ||
            el.closest('#ai-relay-panel') ||
            el.closest('#ai-relay-trigger-btn')
        );
    }

    function isDeepResearchEnabled() {
        if (deepResearchCheckbox) return Boolean(deepResearchCheckbox.checked);
        return Boolean(GM_getValue(DEEP_RESEARCH_KEY, false));
    }

    function getCustomHeader() {
        const raw = customHeaderInput ? customHeaderInput.value : GM_getValue(CUSTOM_HEADER_KEY, '');
        return String(raw || '').trim();
    }

    function getGeminiDeepResearchText() {
        const nodes = queryAllFirst(SELECTORS.gemini.deepResearch).filter((el) => !isExcludedChrome(el));
        for (let i = nodes.length - 1; i >= 0; i--) {
            const txt = cleanResponseText(nodes[i].innerText);
            if (txt.length >= 200) return txt;
        }
        return '';
    }

    function getChatGPTActionBarFallbackText() {
        const main = document.querySelector('main') || document.body;
        if (!main) return '';
        const copyBtn = Array.from(main.querySelectorAll('button[aria-label*="Copy"], button[data-testid*="copy"]'))
            .filter((btn) => !isExcludedChrome(btn))
            .pop();
        if (!copyBtn) return '';

        let node = copyBtn.parentElement;
        for (let i = 0; i < 6 && node && node !== main; i++, node = node.parentElement) {
            const clean = cleanResponseText(node.innerText);
            if (clean.length >= 80) return clean;
        }
        return '';
    }

    function getChatGPTSnapshot(allowExpensiveFallback = true) {
        const nodes = queryAllFirst(SELECTORS.chatgpt.responses);
        if (nodes.length > 0) {
            return {
                count: nodes.length,
                text: cleanResponseText(nodes[nodes.length - 1].innerText),
                source: 'selector'
            };
        }

        if (!allowExpensiveFallback) return cachedFallbackSnap;

        const now = Date.now();
        if (now - lastFallbackScanAt < 1500) return cachedFallbackSnap;
        lastFallbackScanAt = now;

        const main = document.querySelector('main') || document.body;
        const candidates = Array.from(main.querySelectorAll('article, [data-testid*="conversation-turn"], .markdown'))
            .filter((el) => {
                if (isExcludedChrome(el)) return false;
                const txt = cleanResponseText(el.innerText);
                return txt.length >= 40 && !(/this might also interest you/i.test(txt) && txt.length < 250);
            });

        if (candidates.length > 0) {
            cachedFallbackSnap = {
                count: candidates.length,
                text: cleanResponseText(candidates[candidates.length - 1].innerText),
                source: 'fallback'
            };
            return cachedFallbackSnap;
        }

        const anchorText = getChatGPTActionBarFallbackText();
        if (anchorText) {
            cachedFallbackSnap = { count: 1, text: anchorText, source: 'anchor' };
            return cachedFallbackSnap;
        }

        cachedFallbackSnap = { count: 0, text: '', source: 'none' };
        return cachedFallbackSnap;
    }

    function getGeminiSnapshot() {
        const nodes = queryAllFirst(SELECTORS.gemini.responses).filter((el) => !isExcludedChrome(el));
        const chatText = nodes.length > 0 ? cleanResponseText(nodes[nodes.length - 1].innerText) : '';
        const reportText = isDeepResearchEnabled() ? getGeminiDeepResearchText() : '';
        return {
            count: nodes.length,
            text: reportText || chatText,
            chatText,
            source: reportText ? 'deep-research' : 'chat'
        };
    }

    function getLatestResponseText(siteKey) {
        if (siteKey === 'chatgpt') return getChatGPTSnapshot(true).text;
        const snap = getGeminiSnapshot();
        if (isDeepResearchEnabled() && snap.source !== 'deep-research') {
            console.warn('[relay] Deep Research report container not found; falling back to chat response.');
        }
        return snap.text;
    }

    function elementText(el) {
        const raw = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : el.innerText;
        return (raw || '').replace(/\s+/g, '');
    }

    function isInteractableInput(el) {
        if (!el || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return !el.disabled;
        const ce = (el.getAttribute('contenteditable') || '').toLowerCase();
        return el.isContentEditable || ce === 'true' || ce === 'plaintext-only';
    }

    async function waitForInteractableElement(selectorList, timeoutMs, onTick) {
        const t0 = Date.now();
        let lastMatched = null;
        while (Date.now() - t0 < timeoutMs) {
            for (const sel of selectorList) {
                try {
                    const el = document.querySelector(sel);
                    if (el) {
                        lastMatched = sel;
                        if (isInteractableInput(el)) return { el, matchedSelector: sel };
                    }
                } catch (_) {}
            }
            if (onTick) onTick(Math.round((Date.now() - t0) / 1000), lastMatched);
            await sleep(500);
        }
        return { el: null, matchedSelector: lastMatched };
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function clearEditable(el) {
        el.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
    }

    function injectText(el, text) {
        if (!isInteractableInput(el)) return false;
        el.focus();
        const wanted = text.replace(/\s+/g, '').length;
        const landed = (node) => elementText(node).length >= Math.max(1, Math.floor(wanted * 0.9));

        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
            if (setter) setter.call(el, text);
            else el.value = text;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return landed(el);
        }

        try {
            clearEditable(el);
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const pasteEvt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
            el.dispatchEvent(pasteEvt);
            if (landed(el)) return true;
        } catch (_) {}

        try {
            clearEditable(el);
            el.dispatchEvent(new InputEvent('beforeinput', {
                bubbles: true, cancelable: true, inputType: 'insertFromPaste', data: text
            }));
            document.execCommand('insertText', false, text);
            if (landed(el)) return true;
        } catch (_) {}

        return false;
    }

    async function injectWithRetry(selectorList, text, attempts = 4) {
        const wanted = text.replace(/\s+/g, '').length;
        for (let i = 1; i <= attempts; i++) {
            const { el, matchedSelector } = await waitForInteractableElement(selectorList, 10000);
            if (!el) continue;
            const ok = injectText(el, text);
            await sleep(900);
            const live = queryFirst(selectorList);
            if (ok && live && isInteractableInput(live) && elementText(live).length >= Math.max(1, Math.floor(wanted * 0.9))) {
                return live;
            }
            await sleep(800);
        }
        return null;
    }

    function clickSendButton(siteKey, inputEl) {
        let attempts = 0;
        const maxAttempts = 20;
        const timer = setInterval(() => {
            attempts++;
            const btn = queryFirst(SELECTORS[siteKey].sendBtn);
            if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
                btn.click();
                clearInterval(timer);
                return;
            }
            if (attempts >= maxAttempts) {
                clearInterval(timer);
                inputEl.dispatchEvent(new KeyboardEvent('keydown', {
                    key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
                }));
            }
        }, 200);
    }

    function hasChatGPTGenerationStarted(prevCount, prevLastText) {
        if (queryFirst(SELECTORS.chatgpt.stopBtn)) return true;
        const snap = getChatGPTSnapshot(true);
        if (snap.count > prevCount) return true;
        if (snap.text.length > 0 && snap.text !== prevLastText) return true;
        return false;
    }

    function waitForChatGPTCompletion(prevCount, prevLastText, onDone, onFail) {
        let stableTicks = 0;
        let idleAfterStartMs = 0;
        let lastSeenText = '';
        let started = false;
        let elapsedMs = 0;
        const pollMs = 750;

        updateBadge('Waiting for ChatGPT...');

        const interval = setInterval(() => {
            elapsedMs += pollMs;
            if (elapsedMs > CONFIG.CHATGPT_TIMEOUT_MS) {
                clearInterval(interval);
                onFail('Timeout waiting for ChatGPT');
                return;
            }

            const isStreaming = Boolean(queryFirst(SELECTORS.chatgpt.stopBtn));
            const snap = getChatGPTSnapshot(true);
            const currentText = snap.text || (!isStreaming ? getChatGPTActionBarFallbackText() : '');
            const changedFromPrev = currentText.length > 0 && currentText !== prevLastText;

            if (elapsedMs % 5250 === 0) {
                console.log('[relay] snap:', {
                    elapsedMs,
                    started,
                    isStreaming,
                    count: snap.count,
                    prevCount,
                    len: currentText.length,
                    source: snap.source,
                    changedFromPrev
                });
            }

            if (isStreaming || snap.count > prevCount || changedFromPrev) {
                started = true;
            }
            if (!started) {
                if (elapsedMs >= CONFIG.CHATGPT_START_WAIT_MS) {
                    clearInterval(interval);
                    onFail('ChatGPT submit did not start');
                }
                return;
            }

            const hasCopyBar = Boolean(
                document.querySelector('main button[aria-label*="Copy"], main button[data-testid*="copy"]')
            );

            if (!isStreaming && currentText.length > 0) {
                idleAfterStartMs += pollMs;
                const neededTicks = (changedFromPrev && hasCopyBar) ? 2 : CONFIG.STABLE_TICKS;

                if (currentText === lastSeenText) {
                    stableTicks++;
                    if (stableTicks >= neededTicks || idleAfterStartMs >= CONFIG.CHATGPT_IDLE_FALLBACK_MS) {
                        clearInterval(interval);
                        onDone(currentText);
                    }
                } else {
                    lastSeenText = currentText;
                    stableTicks = 0;
                }
            } else {
                idleAfterStartMs = 0;
                lastSeenText = currentText;
                stableTicks = 0;
            }
        }, pollMs);
    }

    function waitForGeminiCompletion(prevCount, prevLastText, onDone, onFail) {
        let stableTicks = 0;
        let lastSeenText = '';
        let started = false;
        let elapsedMs = 0;
        const pollMs = 750;

        const nextCycleNum = totalCycles - remainingCycles + 1;
        updateBadge(`Waiting for Gemini (next cycle ${nextCycleNum}/${totalCycles})...`);

        const interval = setInterval(() => {
            elapsedMs += pollMs;
            if (elapsedMs > CONFIG.GEMINI_TIMEOUT_MS) {
                clearInterval(interval);
                onFail('Timeout waiting for Gemini');
                return;
            }

            const isStreaming = Boolean(queryFirst(SELECTORS.gemini.stopBtn));
            const snap = getGeminiSnapshot();

            if (isStreaming || snap.count > prevCount || (snap.text.length > 0 && snap.text !== prevLastText)) {
                started = true;
            }
            if (!started) return;

            if (!isStreaming && snap.text.length > 0 && snap.text !== prevLastText) {
                if (snap.text === lastSeenText) {
                    stableTicks++;
                    if (stableTicks >= CONFIG.STABLE_TICKS) {
                        clearInterval(interval);
                        onDone(snap.text);
                    }
                } else {
                    lastSeenText = snap.text;
                    stableTicks = 0;
                }
            } else {
                lastSeenText = snap.text;
                stableTicks = 0;
            }
        }, pollMs);
    }

    // ------------------------------------------------------------------ CROSS-TAB EVENT BUS
    function emitEvent(type, payload) {
        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        GM_setValue(BUS_KEY, { id, type, payload, timestamp: Date.now(), v: VERSION });
        return id;
    }

    function flashIdle(ms) {
        setTimeout(() => updateBadge(IDLE_LABEL), ms);
    }

    function dispatchGeminiCycle(geminiReply) {
        const customHeader = getCustomHeader();
        const headerBlock = customHeader ? `${customHeader}\n\n` : '';
        const body = `${AUDIT_PROMPT_PREFIX}${geminiReply}`;
        const combined = `${headerBlock}${body}`;
        const payload = combined.length > CONFIG.MAX_PAYLOAD_CHARS
            ? `${combined.slice(0, CONFIG.MAX_PAYLOAD_CHARS)}\n\n[Truncated at ${CONFIG.MAX_PAYLOAD_CHARS} chars to prevent tab hang]`
            : combined;

        const cycleNum = totalCycles - remainingCycles + 1;
        busy = true;
        acked = false;
        const jobId = emitEvent('GEMINI_TO_CHATGPT', payload);
        currentJobId = jobId;

        GM_setValue(SPAWN_KEY, { jobId, createdAt: Date.now(), claimed: false });
        updateBadge(`Cycle ${cycleNum}/${totalCycles} · Opening new ChatGPT tab...`);
        GM_openInTab(CONFIG.CHATGPT_URL, { active: CONFIG.OPEN_TAB_ACTIVE, insert: true, setParent: true });

        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
            if (busy && !acked) failGemini('No reply from new ChatGPT tab');
            else if (busy) failGemini('Timeout waiting for ChatGPT');
        }, CONFIG.CHATGPT_TIMEOUT_MS + 15000);
    }

    async function handleGeminiToChatGPT(msg) {
        if (GM_getValue(CLAIM_KEY) === msg.id) return;
        GM_setValue(CLAIM_KEY, msg.id);
        GM_setValue(ACK_KEY, msg.id + ':' + Date.now());

        if (busy) {
            emitEvent('CHATGPT_ERROR', 'Dedicated ChatGPT tab is busy with another relay job');
            return;
        }

        busy = true;
        updateBadge('Got Gemini reply, preparing...');

        const { el: firstInput, matchedSelector } = await waitForInteractableElement(
            SELECTORS.chatgpt.input,
            CONFIG.CHATGPT_INPUT_WAIT_MS,
            (sec, sel) => updateBadge(`Waiting for composer (${sec}s${sel ? ` · ${sel}` : ''})...`)
        );

        if (!firstInput) {
            busy = false;
            updateBadge('ChatGPT input not found');
            emitEvent('CHATGPT_ERROR', 'ChatGPT input box not found');
            flashIdle(6000);
            return;
        }

        console.log('[relay] matched ChatGPT input selector:', matchedSelector);
        await sleep(CONFIG.SETTLE_MS);

        const prevSnap = getChatGPTSnapshot(true);
        updateBadge('Pasting Gemini reply...');
        const inputEl = await injectWithRetry(SELECTORS.chatgpt.input, msg.payload);
        if (!inputEl) {
            busy = false;
            updateBadge('Paste into ChatGPT failed');
            emitEvent('CHATGPT_ERROR', 'Pasting into the ChatGPT input failed');
            flashIdle(6000);
            return;
        }
        await sleep(300);
        clickSendButton('chatgpt', inputEl);

        await sleep(2500);
        if (!hasChatGPTGenerationStarted(prevSnap.count, prevSnap.text)) {
            console.warn('[relay] submit did not start on first attempt; retrying send');
            clickSendButton('chatgpt', inputEl);
        }

        waitForChatGPTCompletion(
            prevSnap.count,
            prevSnap.text,
            (replyText) => {
                busy = false;
                emitEvent('CHATGPT_TO_GEMINI', replyText);
                updateBadge('Done — Returned to Gemini');
                flashIdle(3000);
            },
            (err) => {
                busy = false;
                updateBadge(err);
                emitEvent('CHATGPT_ERROR', err);
                flashIdle(4000);
            }
        );
    }

    async function handleChatGPTToGemini(msg) {
        clearTimeout(watchdog);
        const prevSnap = getGeminiSnapshot();
        const completedCycle = totalCycles - remainingCycles + 1;

        updateBadge(`Cycle ${completedCycle}/${totalCycles} · Pasting ChatGPT reply...`);
        const inputEl = await injectWithRetry(SELECTORS.gemini.input, msg.payload);
        if (!inputEl) return failGemini('Paste into Gemini failed');

        remainingCycles = Math.max(0, remainingCycles - 1);

        if (CONFIG.AUTO_SEND_BACK) {
            clickSendButton('gemini', inputEl);
            if (remainingCycles > 0) {
                waitForGeminiCompletion(
                    prevSnap.count,
                    prevSnap.text,
                    (newGeminiReply) => dispatchGeminiCycle(newGeminiReply),
                    (err) => failGemini(err)
                );
                return;
            }
            updateBadge(totalCycles > 1 ? `All ${totalCycles} cycles complete` : 'Cycle complete');
        } else {
            remainingCycles = 0;
            updateBadge('Pasted — review and send');
        }
        busy = false;
        flashIdle(3000);
    }

    function failGemini(text) {
        clearTimeout(watchdog);
        busy = false;
        remainingCycles = 0;
        updateBadge(text);
        flashIdle(4000);
    }

    GM_addValueChangeListener(BUS_KEY, (name, oldVal, newVal, remote) => {
        if (!remote || !newVal || !newVal.type) return;
        if (seenIds.has(newVal.id)) return;
        seenIds.add(newVal.id);
        if (Date.now() - newVal.timestamp > CONFIG.FRESH_MS) return;
        if (newVal.v && newVal.v !== VERSION) {
            console.warn(`[relay] version mismatch: this tab runs v${VERSION}, the other tab sent v${newVal.v}.`);
            toast(`Relay version mismatch: this tab v${VERSION}, other tab v${newVal.v}. Reload both tabs.`);
        }

        if (IS_GEMINI && newVal.type === 'CHATGPT_TO_GEMINI') handleChatGPTToGemini(newVal);
        else if (IS_GEMINI && newVal.type === 'CHATGPT_ERROR') failGemini(String(newVal.payload || 'ChatGPT side failed'));
    });

    GM_addValueChangeListener(ACK_KEY, (name, oldVal, newVal, remote) => {
        if (!remote || !IS_GEMINI || !busy || !currentJobId) return;
        if (typeof newVal === 'string' && newVal.startsWith(currentJobId + ':')) {
            acked = true;
            const cycleNum = totalCycles - remainingCycles + 1;
            updateBadge(`Cycle ${cycleNum}/${totalCycles} · ChatGPT is working...`);
        }
    });

    // ------------------------------------------------------------------ UI
    function getSelectedCycles() {
        const raw = cycleInput ? cycleInput.value : '1';
        const parsed = parseInt(String(raw).trim(), 10);
        return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
    }

    function updateBadge(text) {
        badgeText = text;
        if (uiBtn) uiBtn.textContent = text;
    }

    function onGeminiClick() {
        if (busy) return;
        if (queryFirst(SELECTORS.gemini.stopBtn)) {
            updateBadge('Gemini is still generating');
            flashIdle(2000);
            return;
        }
        const geminiReply = getLatestResponseText('gemini');
        if (!geminiReply) {
            updateBadge('No Gemini reply found');
            flashIdle(2000);
            return;
        }

        const cycles = getSelectedCycles();
        if (!cycles) {
            updateBadge('Invalid cycle count (enter ≥ 1)');
            flashIdle(2500);
            return;
        }

        totalCycles = cycles;
        remainingCycles = cycles;
        dispatchGeminiCycle(geminiReply);
    }

    function clampPanelPosition(panel, left, top) {
        const rect = panel.getBoundingClientRect();
        const maxLeft = Math.max(0, window.innerWidth - rect.width);
        const maxTop = Math.max(0, window.innerHeight - rect.height);
        return {
            left: Math.min(Math.max(0, left), maxLeft),
            top: Math.min(Math.max(0, top), maxTop)
        };
    }

    function applySavedPosition(panel) {
        const saved = GM_getValue(POS_KEY, null);
        if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
            const clamped = clampPanelPosition(panel, saved.left, saved.top);
            panel.style.left = `${clamped.left}px`;
            panel.style.top = `${clamped.top}px`;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
        }
    }

    function makeDraggable(panel) {
        let active = false;
        let moved = false;
        let pointerId = null;
        let startX = 0;
        let startY = 0;
        let origLeft = 0;
        let origTop = 0;

        panel.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target && e.target.closest('input, textarea, select, label')) return;
            active = true;
            moved = false;
            pointerId = e.pointerId;
            const rect = panel.getBoundingClientRect();
            startX = e.clientX;
            startY = e.clientY;
            origLeft = rect.left;
            origTop = rect.top;
        });

        window.addEventListener('pointermove', (e) => {
            if (!active || e.pointerId !== pointerId) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved && Math.hypot(dx, dy) > 6) {
                moved = true;
                panel.style.cursor = 'grabbing';
            }
            if (moved) {
                const clamped = clampPanelPosition(panel, origLeft + dx, origTop + dy);
                panel.style.left = `${clamped.left}px`;
                panel.style.top = `${clamped.top}px`;
                panel.style.right = 'auto';
                panel.style.bottom = 'auto';
            }
        });

        const endDrag = (e) => {
            if (!active || e.pointerId !== pointerId) return;
            active = false;
            pointerId = null;
            panel.style.cursor = 'grab';
            if (moved) {
                suppressNextClick = true;
                const rect = panel.getBoundingClientRect();
                GM_setValue(POS_KEY, { left: Math.round(rect.left), top: Math.round(rect.top) });
                setTimeout(() => { suppressNextClick = false; }, 0);
            }
        };

        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);

        panel.addEventListener('click', (e) => {
            if (suppressNextClick) {
                e.preventDefault();
                e.stopPropagation();
                suppressNextClick = false;
            }
        }, true);
    }

    function mountUI() {
        if (!IS_GEMINI && !IS_CHATGPT) return;
        if (uiPanel && uiPanel.isConnected) return;

        if (!uiPanel) {
            uiPanel = document.createElement('div');
            uiPanel.id = 'ai-relay-panel';
            Object.assign(uiPanel.style, {
                position: 'fixed', bottom: '110px', right: '24px', zIndex: '2147483647',
                display: 'inline-flex', flexDirection: 'column', alignItems: 'stretch', gap: '6px',
                padding: '8px 10px', fontFamily: 'system-ui, -apple-system, sans-serif', background: '#14171f',
                border: '1px solid rgba(255,255,255,0.22)', borderRadius: '10px',
                boxShadow: '0 4px 12px rgba(0,0,0,0.4)', cursor: 'grab', userSelect: 'none'
            });

            if (IS_GEMINI) {
                customHeaderInput = document.createElement('textarea');
                customHeaderInput.id = 'ai-relay-custom-header';
                customHeaderInput.rows = 2;
                customHeaderInput.placeholder = 'Optional text posted at the very top of ChatGPT payload...';
                customHeaderInput.value = GM_getValue(CUSTOM_HEADER_KEY, '');
                Object.assign(customHeaderInput.style, {
                    width: '320px', padding: '6px 8px', fontSize: '11px', lineHeight: '1.35',
                    color: '#f1f5f9', background: '#1d2230', border: '1px solid rgba(255,255,255,0.2)',
                    borderRadius: '6px', resize: 'vertical', cursor: 'text'
                });
                customHeaderInput.addEventListener('input', () => {
                    GM_setValue(CUSTOM_HEADER_KEY, customHeaderInput.value);
                });
                uiPanel.appendChild(customHeaderInput);

                const controlsRow = document.createElement('div');
                Object.assign(controlsRow.style, {
                    display: 'inline-flex', alignItems: 'center', gap: '6px'
                });

                const label = document.createElement('label');
                label.textContent = 'Cycles';
                label.htmlFor = 'ai-relay-cycles-input';
                Object.assign(label.style, { fontSize: '11px', fontWeight: '600', color: '#cfd6e4' });

                cycleInput = document.createElement('input');
                cycleInput.id = 'ai-relay-cycles-input';
                cycleInput.type = 'number';
                cycleInput.min = '1';
                cycleInput.max = '99';
                cycleInput.step = '1';
                cycleInput.value = '1';
                Object.assign(cycleInput.style, {
                    width: '48px', padding: '5px 6px', fontSize: '12px', fontWeight: '600',
                    color: '#ffffff', background: '#222736', border: '1px solid rgba(255,255,255,0.25)',
                    borderRadius: '6px', cursor: 'text'
                });
                cycleInput.addEventListener('change', () => {
                    const n = parseInt(cycleInput.value, 10);
                    if (!Number.isInteger(n) || n < 1) cycleInput.value = '1';
                });

                const drWrap = document.createElement('label');
                drWrap.htmlFor = 'ai-relay-deep-research-checkbox';
                Object.assign(drWrap.style, {
                    display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '0 4px',
                    fontSize: '11px', fontWeight: '600', color: '#cfd6e4', cursor: 'pointer'
                });

                deepResearchCheckbox = document.createElement('input');
                deepResearchCheckbox.id = 'ai-relay-deep-research-checkbox';
                deepResearchCheckbox.type = 'checkbox';
                deepResearchCheckbox.checked = Boolean(GM_getValue(DEEP_RESEARCH_KEY, false));
                deepResearchCheckbox.style.cursor = 'pointer';
                deepResearchCheckbox.addEventListener('change', () => {
                    GM_setValue(DEEP_RESEARCH_KEY, Boolean(deepResearchCheckbox.checked));
                });

                const drText = document.createElement('span');
                drText.textContent = 'Deep Research';
                drWrap.append(deepResearchCheckbox, drText);

                controlsRow.append(label, cycleInput, drWrap);
                uiPanel.appendChild(controlsRow);
            }

            uiBtn = document.createElement('button');
            uiBtn.id = 'ai-relay-trigger-btn';
            Object.assign(uiBtn.style, {
                padding: '8px 12px', fontSize: '12px', fontWeight: '600', color: '#ffffff',
                background: IS_GEMINI ? '#1a73e8' : '#10a37f', border: '1px solid rgba(255,255,255,0.2)',
                borderRadius: '7px', cursor: IS_GEMINI ? 'pointer' : 'grab'
            });
            if (IS_GEMINI) uiBtn.addEventListener('click', onGeminiClick);

            uiPanel.appendChild(uiBtn);
            makeDraggable(uiPanel);
        }

        uiBtn.textContent = badgeText;
        document.documentElement.appendChild(uiPanel);
        applySavedPosition(uiPanel);
    }

    let mountTimer = null;
    function scheduleMountUI() {
        if (mountTimer) return;
        mountTimer = setTimeout(() => {
            mountTimer = null;
            mountUI();
        }, 300);
    }

    mountUI();
    const obsTarget = document.body || document.documentElement;
    new MutationObserver(scheduleMountUI).observe(obsTarget, { childList: true });

    if (IS_CHATGPT) {
        const pending = GM_getValue(BUS_KEY);
        const spawn = GM_getValue(SPAWN_KEY);
        const canClaim =
            pending &&
            pending.type === 'GEMINI_TO_CHATGPT' &&
            spawn &&
            spawn.jobId === pending.id &&
            !spawn.claimed &&
            Date.now() - pending.timestamp < CONFIG.PENDING_MS &&
            GM_getValue(CLAIM_KEY) !== pending.id &&
            !seenIds.has(pending.id);

        if (canClaim) {
            GM_setValue(SPAWN_KEY, { ...spawn, claimed: true, claimedAt: Date.now() });
            seenIds.add(pending.id);
            handleGeminiToChatGPT(pending);
        }
    }
})();
