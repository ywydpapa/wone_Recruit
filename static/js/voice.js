(function() {
    const V = window.VoiceParse;
    const SS_ON = 'voice_on';
    const LS_GUIDED = 'voice_guided';
    const MAX_VAD_SAMPLES = 16000 * 60;
    const HELP = '잘 못 알아들었어요. 메뉴 이름이나 화면 읽어줘라고 말씀해 주세요';
    const HELP_ALL = '이렇게 말해 보세요. 채용정보 열어줘, 이력서 작성, 지원동기 작성, 사무직 검색, '
        + '뒤로 가기, 아래로, 다음 페이지, 화면 읽어줘, 그만';
    const TTS_CACHE_MAX = 50;
    // 명령 후 후속 발화 대기 시간임. 인식 지연을 고려하여 발화 시작 시각 기준으로 계산함
    const FOLLOW_MS = 10000;
    const CHAT = /(니다|네요|네|어요|아요|요|죠|까|야)$/;
    const ROW_GROUP_SEL = '#main [role=group][aria-label]';

    const cfg = JSON.parse(document.getElementById('a11yInit').textContent);
    const statusEl = document.getElementById('voiceStatus');
    const onBtn = document.getElementById('a11yVoiceOn');
    const mic = document.getElementById('a11yMic');

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = {
        mjs: '/static/vendor/vad/ort-wasm-simd-threaded.mjs?v=20261021',
        wasm: '/static/vendor/vad/ort-wasm-simd-threaded.wasm?v=20261021',
    };

    let playing = false;
    let audioEl = null, endPlay = null;
    let ttsDown = false; // 기기 음성과 /api/tts가 모두 실패하면 해당 페이지에서는 글자로만 안내함
    let ttsCache = new Map();
    let speakGen = 0;

    let micVad = null, actx = null, micP = null;
    let alwaysOn = false;
    let muted = false;
    let inflight = false;
    let talking = false;
    let speechAt = 0;
    let armedUntil = 0; // 이 시각 이전 발화는 호출어(하이원) 없이 처리함
    let armedQuiet = false;
    let waiter = null;
    let flow = 0;
    let dict = null; // { el, btn, stack, queue }
    let intentModel = null;
    const pageCmds = [];
    const freeCmds = [];
    // 메뉴명/버튼명 완전일치, 입력칸 값 입력이 모두 실패한 뒤에만 시도하는 후순위 명령임
    const lateCmds = [];

    // mode: speak(안내 중, 마이크 꺼짐) / listen(발화 가능)
    function setStatus(msg, mode) {
        statusEl.dataset.mode = mode || '';
        statusEl.textContent = msg;
        statusEl.hidden = !msg;
    }

    // 페이지 이동 시 크롬 사용자 활성화 초기화. 클릭 또는 키 입력 전까지 음성 출력 차단
    function needGesture() {
        setStatus('화면을 한 번 누르거나 아무 키나 눌러 주세요');
        return new Promise(res => {
            const go = () => {
                document.removeEventListener('pointerdown', go);
                document.removeEventListener('keydown', go);
                if (actx) actx.resume();
                if (audioEl) audioEl.play().catch(() => {});
                setStatus('');
                res();
            };
            document.addEventListener('pointerdown', go);
            document.addEventListener('keydown', go);
        });
    }

    async function fetchTts(text) {
        const key = cfg.tts_voice + cfg.tts_speed + text;
        const cached = ttsCache.get(key);
        if (cached) return cached;
        const fd = new FormData();
        fd.append('text', text);
        fd.append('voice', cfg.tts_voice || 'F1');
        fd.append('speed', cfg.tts_speed || 'normal');
        fd.append('csrf_token', document.querySelector('meta[name="csrf-token"]').content);
        const res = await fetch('/api/tts', { method: 'POST', body: fd });
        if (res.redirected) {
            location.href = res.url;
            throw new Error('redirected');
        }
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw { status: res.status, msg: body.error };
        }
        const url = URL.createObjectURL(await res.blob());
        if (text.length <= 20) {
            if (ttsCache.size >= TTS_CACHE_MAX) {
                const first = ttsCache.keys().next().value;
                URL.revokeObjectURL(ttsCache.get(first));
                ttsCache.delete(first);
            }
            ttsCache.set(key, url);
        }
        return url;
    }

    function playUrl(url) {
        return new Promise(res => {
            endPlay = res;
            audioEl = new Audio(url);
            audioEl.onended = res;
            audioEl.onerror = res;
            audioEl.play().catch(e => {
                if (e.name === 'NotAllowedError') needGesture();
                res();
            });
        });
    }

    const MALE_RE = /InJoon|Hyunsu|BongJin|GookMin|Minsu/i;
    const RATES = { slow: 0.85, normal: 1, fast: 1.2 };

    // 크롬은 초기 로드 시 getVoices()가 빈 배열을 반환하므로 voiceschanged를 1회 대기함
    function koVoices() {
        const synth = window.speechSynthesis;
        if (!synth) return Promise.resolve([]);
        const list = () => synth.getVoices().filter(v => v.lang.replace('_', '-') === 'ko-KR');
        if (synth.getVoices().length) return Promise.resolve(list());
        return new Promise(res => {
            synth.addEventListener('voiceschanged', () => res(list()), { once: true });
            setTimeout(() => res(list()), 1000);
        });
    }

    // 온라인 음성은 읽는 글이 MS/구글 서버로 전송되므로 기기에 설치된 음성만 사용함
    async function pickVoice() {
        const vs = (await koVoices()).filter(v => v.localService);
        if (!vs.length) return null;
        const male = cfg.tts_voice === 'M1';
        const rank = v => (MALE_RE.test(v.name) === male ? 0 : 10) + (/Natural/.test(v.name) ? 0 : /Google/.test(v.name) ? 1 : 2);
        return vs.sort((a, b) => rank(a) - rank(b))[0];
    }

    // 크롬은 한 번에 15초 넘게 읽으면 중단되므로 문장 단위로 나누어 읽음
    async function speakBrowser(text, voice, gen) {
        for (const s of V.sentences(text)) {
            if (gen !== speakGen) return;
            await new Promise(res => {
                const u = new SpeechSynthesisUtterance(s);
                u.lang = 'ko-KR';
                u.voice = voice;
                u.rate = RATES[cfg.tts_speed] || 1;
                u.onend = res;
                u.onerror = async e => {
                    if (e.error !== 'not-allowed') return res();
                    await needGesture();
                    if (gen === speakGen) window.speechSynthesis.speak(u);
                    else res();
                };
                window.speechSynthesis.speak(u);
            });
        }
    }

    // 재생 중 promise도 함께 해제해야 speak 대기 측이 멈추지 않음
    function cutAudio() {
        if (audioEl) audioEl.pause();
        if (endPlay) endPlay();
        if (window.speechSynthesis) window.speechSynthesis.cancel();
    }

    function dropPrefetch(p) {
        p.then(url => {
            if (![...ttsCache.values()].includes(url)) URL.revokeObjectURL(url);
        }, () => {});
    }

    async function speakSentences(text, gen) {
        const parts = V.sentences(text);
        if (!parts.length) return;
        let next = fetchTts(parts[0]);
        for (let i = 0; i < parts.length; i++) {
            if (gen !== speakGen) {
                dropPrefetch(next);
                return;
            }
            let url;
            try {
                url = await next;
            } catch (e) {
                if (e.status === 503 || e instanceof TypeError) {
                    ttsDown = true;
                    return;
                }
                // 400 등 해당 문장만 실패한 경우 건너뛰고 계속 진행함
                if (i + 1 < parts.length) next = fetchTts(parts[i + 1]);
                continue;
            }
            if (i + 1 < parts.length) next = fetchTts(parts[i + 1]);
            if (gen !== speakGen) {
                dropPrefetch(next);
                return;
            }
            await playUrl(url);
            if (![...ttsCache.values()].includes(url)) URL.revokeObjectURL(url);
        }
    }

    // 읽는 중에도 중지 명령은 수신함 (헤드셋 사용 전제)
    // 스크린리더 모드는 소리 대신 말풍선(role=status)만 갱신하고, 스크린리더가 읽는 동안 마이크를 일시 중지함
    async function speak(text, bargeIn) {
        setStatus(text, 'speak');
        if (!cfg.sr_mode) document.getElementById('srLive').textContent = text;
        if (!text) return;
        const gen = ++speakGen;
        cutAudio();
        muted = !bargeIn;
        if (muted && micVad) await micVad.pause();
        playing = true;
        if (cfg.sr_mode) {
            await new Promise(res => setTimeout(res, Math.min(text.length * 60, 5000)));
        } else {
            const voice = await pickVoice();
            if (voice) await speakBrowser(text, voice, gen);
            else if (!ttsDown) await speakSentences(text, gen);
        }
        if (gen === speakGen) {
            playing = false;
            muted = false;
            if (micVad) await micVad.start();
            if (dict) setStatus('듣는 중', 'listen');
        }
    }

    async function openMic() {
        actx = new AudioContext();
        if (actx.state === 'suspended') needGesture();
        try {
            micVad = await vad.MicVAD.new({
                audioContext: actx,
                model: 'v5',
                baseAssetPath: '/static/vendor/vad/',
                onnxWASMBasePath: {
                    mjs: '/static/vendor/vad/ort-wasm-simd-threaded.mjs?v=20261021',
                    wasm: '/static/vendor/vad/ort-wasm-simd-threaded.wasm?v=20261021',
                },
                ortConfig: (ortInstance) => {
                    ortInstance.env.wasm.numThreads = 1;
                    ortInstance.env.wasm.wasmPaths = {
                        mjs: '/static/vendor/vad/ort-wasm-simd-threaded.mjs?v=20261021',
                        wasm: '/static/vendor/vad/ort-wasm-simd-threaded.wasm?v=20261021',
                    };
                },
                redemptionMs: 1000,
                preSpeechPadMs: 300,
                minSpeechMs: 300,
                startOnLoad: false,
                // 문장마다 트랙을 다시 잡지 않도록 스트림을 유지함
                pauseStream: async () => {},
                resumeStream: async s => s,
                onSpeechStart: onVadSpeechStart,
                onSpeechEnd: onVadSpeechEnd,
                onVADMisfire: () => { talking = false; },
            });
        } catch (e) {
            actx.close();
            actx = null;
            throw e;
        }
        await micVad.start();
    }

    function closeMic() {
        if (!micVad) return;
        micVad.destroy();
        actx.close();
        micVad = actx = null;
        micP = null;
    }

    function ensureMic() {
        micP ||= openMic().then(() => true, async e => {
            micP = null;
            micVad = null;
            const msg = e && e.name === 'NotAllowedError' ? '마이크를 쓸 수 없어요' : '음성 인식을 준비하지 못했어요';
            await speak(msg);
            setAlways(false, true);
            return false;
        });
        return micP;
    }

    function listening() {
        return !muted && !inflight && (alwaysOn || waiter || dict || Date.now() < armedUntil);
    }

    function onVadSpeechStart() {
        talking = true;
        speechAt = Date.now();
        if (listening()) setStatus('듣는 중', 'listen');
        if (dict) resetDictTimer();
    }

    async function onVadSpeechEnd(pcm) {
        talking = false;
        // voice_auto 시 탭마다 마이크 활성화, STT는 직렬 처리. 숨은 탭 발화는 전송 제외
        if (document.hidden) return;
        if (!listening()) {
            if (dict && inflight) dict.queue.push(pcm);
            return;
        }
        if (pcm.length > MAX_VAD_SAMPLES) {
            await speak('너무 길어요. 나눠서 말해 주세요');
            return;
        }
        recognize(pcm);
    }

    function toWav(pcm) {
        const n = pcm.length;
        const view = new DataView(new ArrayBuffer(44 + n * 2));
        const str = (o, s) => {
            for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
        };
        str(0, 'RIFF');
        view.setUint32(4, 36 + n * 2, true);
        str(8, 'WAVE');
        str(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, 16000, true);
        view.setUint32(28, 32000, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        str(36, 'data');
        view.setUint32(40, n * 2, true);
        let o = 44;
        for (let i = 0; i < n; i++) {
            view.setInt16(o, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
            o += 2;
        }
        return new Blob([view], { type: 'audio/wav' });
    }

    async function stt(wav) {
        const fd = new FormData();
        fd.append('audio', wav, 'voice.wav');
        fd.append('csrf_token', document.querySelector('meta[name="csrf-token"]').content);
        const res = await fetch('/api/stt', { method: 'POST', body: fd });
        if (res.redirected) {
            location.href = res.url;
            return '';
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw { status: res.status, msg: body.error };
        return body.text || '';
    }

    function drainDictQueue() {
        if (!dict || !dict.queue.length) return;
        recognize(dict.queue.shift());
    }

    async function recognize(pcm) {
        inflight = true;
        setStatus('알아듣는 중. 잠시만요', 'busy');
        const id = flow;
        const at = speechAt;
        let text;
        try {
            text = await stt(toWav(pcm));
        } catch (e) {
            inflight = false;
            drainDictQueue();
            if (id !== flow) return;
            if (e.status === 503) {
                await speak(e.msg || '지금은 음성 인식을 쓸 수 없어요');
                setAlways(false, true);
                stop();
            } else if (dict) {
                await speak('잘 못 들었어요');
                resetDictTimer();
            } else {
                await speak('잠시 후 다시 시도해 주세요');
                if (waiter) resolveWaiter('');
            }
            return;
        }
        inflight = false;
        drainDictQueue();
        if (id !== flow) return;
        heard(text.trim(), at);
    }

    function follow(cmd, quiet) {
        armedUntil = 0;
        start(async () => {
            if (await run(cmd, quiet) === false || !alwaysOn) return;
            armedUntil = Date.now() + FOLLOW_MS;
            armedQuiet = true;
        });
    }

    function heard(text, at) {
        if (waiter) return resolveWaiter(text);
        if (dict) return dictHeard(text);
        if (at < armedUntil) {
            const cmd = V.stripWake(text);
            if (cmd) return follow(cmd);
            if (cmd === null && V.squash(text).length > 1 && !V.isJunk(text)) return follow(text, armedQuiet);
            if (cmd === null) return setStatus(alwaysOn ? '대기 중' : '');
        }
        const cmd = V.stripWake(text);
        if (cmd === null) {
            // 읽는 중에는 호출어 없이 중지 명령만 수신함
            if (playing && V.classify(text).kind === 'stop') return stop();
            // 확인된 명령은 호출어 없이 처리하고, 그 외는 무시함
            if (alwaysOn && !V.isJunk(text) && !CHAT.test(V.squash(text)) && known(text)) return follow(text, true);
            setStatus(alwaysOn ? '대기 중' : '');
            return;
        }
        if (!cmd) {
            armedUntil = Date.now() + 5000;
            armedQuiet = false;
            speak('네');
            return;
        }
        follow(cmd);
    }

    function resolveWaiter(text) {
        const w = waiter;
        waiter = null;
        w(text);
    }

    function listen(msg) {
        return new Promise(res => {
            let timer;
            const done = text => {
                clearTimeout(timer);
                res(text);
            };
            // CPU 인식에 약 7초가 소요되므로 발화 중이거나 인식 중이면 결과를 기다림
            const tick = () => {
                if (waiter !== done) return;
                if (talking || inflight) timer = setTimeout(tick, 1000);
                else resolveWaiter('');
            };
            timer = setTimeout(tick, 10000);
            waiter = done;
            setStatus(msg || '듣는 중. 말씀하세요', 'listen');
        });
    }

    // enterYes이면 Enter도 긍정 응답으로 처리함
    async function ask(q, enterYes) {
        const id = flow;
        let yes = false;
        const onKey = e => {
            if (e.key !== 'Enter' || e.isComposing) return;
            e.preventDefault();
            e.stopPropagation();
            yes = true;
            cutAudio();
            if (waiter) resolveWaiter('네');
        };
        if (enterYes) document.addEventListener('keydown', onKey, true);
        try {
            for (let i = 0; i < 3; i++) {
                await speak(i ? '잘 못 들었어요. ' + q : q);
                if (yes) return '네';
                if (id !== flow || !await ensureMic()) return null;
                const raw = await listen(enterYes && '듣는 중. 말씀하시거나 Enter를 누르세요');
                if (id !== flow) return null;
                if (!raw) continue;
                const t = V.stripWake(raw) ?? raw;
                const k = V.classify(t).kind;
                return k === 'stop' || k === 'cancel' ? null : t;
            }
        } finally {
            document.removeEventListener('keydown', onKey, true);
        }
        await speak('음성 입력을 끝낼게요');
        return null;
    }

    async function start(fn) {
        flow++;
        try {
            await fn();
        } finally {
            if (!alwaysOn && !waiter && !dict) closeMic();
        }
    }

    function stop() {
        flow++;
        speakGen++;
        armedUntil = 0;
        cutAudio();
        playing = false;
        muted = false;
        if (micVad) micVad.start();
        if (waiter) resolveWaiter('');
        setStatus(alwaysOn ? '대기 중' : '');
    }

    function visible(el) {
        return el.getClientRects().length > 0;
    }

    function labelText(l) {
        return l.textContent.replace(/\*/g, '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
    }

    function fieldValue(el) {
        if (!el) return '';
        if (el.tagName === 'SELECT') return el.value ? el.options[el.selectedIndex].textContent.trim() : '선택 안 함';
        if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? '선택됨' : '선택 안 됨';
        if (el.type === 'file') return el.files.length ? '파일 있음' : '파일 없음';
        return el.value || '비어 있음';
    }

    function tableLines(t) {
        const heads = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
        const rows = [...t.querySelectorAll('tbody tr')].filter(visible);
        const lines = [];
        if (t.caption) lines.push(t.caption.textContent.trim());
        rows.slice(0, 20).forEach((tr, i) => {
            const cells = [...tr.children].map((td, k) => {
                const v = td.textContent.replace(/\s+/g, ' ').trim();
                return v ? (heads[k] ? heads[k] + ' ' : '') + v : '';
            }).filter(Boolean);
            lines.push((i + 1) + '행, ' + cells.join(', '));
        });
        if (rows.length > 20) lines.push('이하 ' + (rows.length - 20) + '행 생략');
        return lines;
    }

    function cardText(el) {
        const txt = s => (el.querySelector(s)?.innerText || '').replace(/\s+/g, ' ').trim();
        if (el.matches('.dash-pipeline-step')) return txt('.dash-pipeline-label') + ', ' + txt('.dash-pipeline-count');
        if (el.matches('.dash-session-item')) return [txt('.dash-session-name'), txt('.dash-session-type'), txt('.dash-session-time')].filter(Boolean).join(', ').replace(/\u00b7/g, ',');
        if (el.matches('.schedule-filter-tab')) return el.innerText.trim().replace(/\s+(\d+)$/, ', $1') + (el.matches('.active') ? ', 선택됨' : '');
        if (el.matches('.schedule-event')) {
            const meta = [...el.querySelectorAll('.schedule-event-meta > span')].map(s => s.innerText.trim());
            return [txt('.schedule-event-time'), txt('.schedule-event-title'), ...meta, txt('.schedule-badge')].filter(Boolean).join(', ');
        }
        return el.innerText.split('\n').map(t => t.trim()).filter(Boolean).join(', ');
    }

    function screenLines() {
        const lines = [];
        const cards = '.dash-metric-card, .dash-section-header > span, .dash-pipeline-step, .dash-session-item, .dash-empty, .dash-summary-item, a > .content-card, '
            + '.schedule-filter-tab, .cal-month-title, .schedule-date-header, .schedule-event, .schedule-empty';
        document.querySelectorAll(`#main :is(h1, h2, h3, h4, label[for], table, ${cards})`).forEach(el => {
            if (!visible(el) || (el.tagName !== 'TABLE' && el.closest('table'))) return;
            if (el.tagName === 'TABLE') lines.push(...tableLines(el));
            else if (el.tagName === 'LABEL') lines.push(labelText(el) + ', ' + fieldValue(document.getElementById(el.htmlFor)));
            else if (el.matches(cards)) lines.push(cardText(el));
            else lines.push(el.textContent.replace(/\s+/g, ' ').trim());
        });
        return lines.filter(Boolean);
    }

    async function readScreen() {
        const id = flow;
        const lines = screenLines();
        if (!lines.length) return speak('읽을 내용이 없어요');
        for (const line of lines) {
            if (id !== flow) return;
            await speak(line, true);
        }
    }

    function whereText() {
        const link = document.querySelector('#sidebar a.sidebar-link.active');
        const h1 = document.querySelector('#main .page-header h1, #main .page-header h2');
        const parts = [];
        if (link) {
            let sec = link.previousElementSibling;
            while (sec && !sec.classList.contains('sidebar-section')) sec = sec.previousElementSibling;
            if (sec) parts.push(sec.textContent.trim());
            parts.push(link.textContent.trim());
        }
        if (h1 && (!link || h1.textContent.trim() !== link.textContent.trim())) parts.push(h1.textContent.trim());
        return (parts.length ? parts.join(', ') : document.title) + ' 화면이에요';
    }

    function setField(el, v) {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        // 자격증, 학교는 목록 기준으로 명칭과 발급기관을 보정함
        if (el.tagName === 'INPUT') window.refResolve?.(el);
    }

    function optLabel(o) {
        return o.textContent.trim().replace(/\s*\(.*\)$/, '');
    }

    function linkLabel(a) {
        return (a.querySelector('span:not(.sidebar-badge)') || a).textContent.trim();
    }

    function btnLabel(b) {
        return (b.tagName === 'INPUT' ? b.value : b.textContent.trim()) || b.getAttribute('aria-label') || b.title || '';
    }

    // 후보가 여럿이면 3개까지 번호로 다시 물음. q가 null이면 후보 전체로 다시 물음
    async function pick(q, els, labelOf, exact) {
        const idxs = q === null ? els.map((_, i) => i) : V.match(q, els.map(labelOf), exact);
        if (idxs.length <= 1) return idxs.length ? els[idxs[0]] : null;
        const opts = idxs.slice(0, 3).map(i => els[i]);
        const names = opts.map(labelOf);
        const ans = await ask(names.map((n, i) => (i + 1) + '번 ' + n).join(', ') + '. 몇 번이요?');
        if (!ans) return null;
        const s = ans.replace(/번.*$/, '').trim();
        const n = V.ORD[s] || V.money(s);
        if (n >= 1 && n <= opts.length) return opts[n - 1];
        const again = V.match(ans, names);
        return again.length === 1 ? opts[again[0]] : null;
    }

    // 구직자 화면은 사이드바가 없으므로 GNB와 마이페이지 메뉴 전체를 후보로 사용함
    function navLinks() {
        const out = [...document.querySelectorAll('#sidebar a.sidebar-link[href], .gnb-menu a[href]')]
            .map(a => ({ href: a.href, label: linkLabel(a) }));
        const menu = document.getElementById('voiceMenu');
        if (menu) {
            JSON.parse(menu.textContent).forEach(([, links]) => links.forEach(([href, label]) => out.push({ href, label })));
        }
        return out;
    }

    // 별칭이면 메뉴명을 말한 것과 동일하게 보고 바로 이동함
    async function nav(q, exact, confirm) {
        const alias = V.navAlias(q);
        const l = await pick(alias || q, navLinks(), l => l.label, exact || !!alias);
        if (!l) return false;
        if (confirm && !alias) {
            const ans = await ask(l.label + ' 화면으로 갈까요?', true);
            if (!ans || V.yesno(ans) !== 'yes') {
                await speak('이동하지 않았어요');
                return true;
            }
        }
        await speak(l.label + ' 화면으로 갈게요');
        location.href = l.href;
        return true;
    }

    function clickables() {
        const root = document.querySelector('.modal.show') || document.getElementById('main');
        return [...root.querySelectorAll('button, a.btn, input[type=submit]')].filter(b => !b.disabled && visible(b));
    }

    function hiddenClickables() {
        const root = document.querySelector('.modal.show') || document.getElementById('main');
        return [...root.querySelectorAll('button, a.btn, input[type=submit]')].filter(b => !b.disabled && !visible(b));
    }

    async function press(q, exact) {
        let el = await pick(q, clickables(), btnLabel, exact);
        if (!el) {
            const hidden = await pick(q, hiddenClickables(), btnLabel, exact);
            const sec = hidden && hidden.closest('.d-none');
            const toggle = sec && document.querySelector('.section-toggle-btn[data-target="' + sec.id + '"]');
            if (toggle) {
                toggle.click();
                el = hidden;
            }
        }
        if (!el) return false;
        // 브라우저 필수 입력 말풍선은 화면 표시만 되므로 음성으로 안내
        if (el.type === 'submit' && el.form) {
            const empty = [...el.form.elements].filter(f => f.willValidate && f.validity.valueMissing);
            if (empty.length) {
                empty[0].focus();
                const names = [...new Set(empty.map(fieldName))].join(', ');
                await speak('필수 항목이 비어 있어요. ' + V.josa(names, '을', '를') + ' 입력해 주세요');
                return true;
            }
        }
        const risky = (el.type === 'submit' && el.form) || /\bbtn-(outline-)?danger\b/.test(el.className)
            || el.hasAttribute('data-confirm') || /삭제|제출|취소|승인|반려|탈퇴|철회|비활성화|전달/.test(btnLabel(el));
        if (risky) {
            const ans = await ask(btnLabel(el) + ' 버튼을 누를까요?', true);
            if (!ans || V.yesno(ans) !== 'yes') {
                await speak('누르지 않았어요');
                return true;
            }
        }
        el.click();
        return true;
    }

    // role=group[aria-label]이 섹션명 숫자 형태라는 전제로 파싱함
    function rowGroups() {
        return [...document.querySelectorAll(ROW_GROUP_SEL)].filter(visible).map(g => {
            const m = g.getAttribute('aria-label').match(/^(.+?)\s*([0-9]+)$/);
            return m ? { section: m[1], n: Number(m[2]), el: g } : null;
        }).filter(Boolean);
    }

    function fieldGroup(el, groups) {
        const g = el.closest('[role=group][aria-label]');
        return g ? groups.find(x => x.el === g) : null;
    }

    // 같은 라벨이 행마다 반복되면 접두어, 포커스, 마지막 행 순으로 선택함
    function pickRowField(cands, groups, prefix) {
        if (prefix) {
            const hit = cands.find(f => {
                const g = fieldGroup(f.el, groups);
                return g && g.section === prefix.section && g.n === prefix.ord;
            });
            if (hit) return hit;
        }
        const cur = document.activeElement && document.activeElement.closest('[role=group]');
        const active = cur && cands.find(f => f.el.closest('[role=group]') === cur);
        return active || cands[cands.length - 1];
    }

    function known(text) {
        const c = V.classify(text);
        if (['where', 'read', 'help', 'back', 'page', 'scroll', 'apply', 'voiceoff', 'search', 'theme'].includes(c.kind)) return true;
        const q = c.arg || text;
        if (V.navAlias(q) || V.match(q, navLinks().map(l => l.label), true).length) return true;
        if (V.match(q, clickables().map(btnLabel), true).length) return true;
        return !!V.splitLabel(text, labelNames()) || freeCmds.some(f => f(text));
    }

    function labelNames() {
        return [...document.querySelectorAll('#main label[for]')].filter(visible)
            .flatMap(l => labelText(l).split('/').map(n => n.trim()));
    }

    async function fill(text) {
        const groups = rowGroups();
        const sections = [...new Set(groups.map(g => g.section))];
        const prefix = V.rowPrefix(text, sections);
        const body = prefix ? prefix.rest : text;

        const all = [...document.querySelectorAll('#main label[for]')].filter(visible)
            .map(l => ({ name: labelText(l), el: document.getElementById(l.htmlFor) }))
            .filter(f => f.el && f.name && !f.el.disabled && !f.el.readOnly);
        const byName = new Map();
        all.forEach(f => {
            if (!byName.has(f.name)) byName.set(f.name, []);
            byName.get(f.name).push(f);
        });
        const fields = [...byName.values()].map(cands => cands.length > 1 ? pickRowField(cands, groups, prefix) : cands[0]);

        // 복수 라벨은 각각 인식함
        const alts = fields.flatMap(f => [f, ...(f.name.includes('/') ? f.name.split('/').map(n => ({ ...f, name: n.trim() })) : [])]);
        const hit = V.splitLabel(body, alts.map(f => f.name));
        if (!hit) return false;
        const { name, el } = alts[hit.idx];
        let val = hit.value;
        // 라벨만 호출한 경우 다음 발화를 값으로 입력함
        if (!val) {
            el.focus();
            const ans = await ask(V.josa(name, '을', '를') + ' 말씀하세요');
            // 답변이 명령이면 값 입력 제외. 명령어가 칸에 입력되는 문제 방지
            if (ans && known(ans)) {
                await run(ans);
                return true;
            }
            val = ans && V.valueText(ans);
            if (!val) return true;
        }
        let said = val;
        const g = fieldGroup(el, groups);
        const ctx = g ? g.section + ' ' + g.n + ', ' : '';

        if (el.type === 'date') {
            const d = V.date(val, new Date());
            if (!d) {
                await speak('날짜를 못 알아들었어요. 예를 들어 어제, 9월 3일처럼 말해 주세요');
                return true;
            }
            if (el.max && d > el.max) {
                await speak(V.dateText(el.max) + ' 이후 날짜는 넣을 수 없어요');
                return true;
            }
            setField(el, d);
            said = V.dateText(d);
        } else if (el.type === 'month') {
            const d = V.month(val, new Date());
            if (!d) {
                await speak('월을 못 알아들었어요. 예를 들어 2020년 3월처럼 말해 주세요');
                return true;
            }
            if (el.max && d > el.max) {
                await speak(V.monthText(el.max) + ' 이후는 넣을 수 없어요');
                return true;
            }
            setField(el, d);
            said = V.monthText(d);
        } else if (/금액/.test(name) || el.inputMode === 'numeric') {
            const n = V.money(val);
            if (!n) {
                await speak('금액을 못 알아들었어요. 예를 들어 3만 5천원처럼 말해 주세요');
                return true;
            }
            setField(el, String(n));
            said = null;
        } else if (el.tagName === 'SELECT') {
            const o = await pick(val, [...el.options].filter(o => o.value && !o.hidden), optLabel);
            if (!o) {
                await speak(name + ' 항목에 ' + V.josa(val, '은', '는') + ' 없어요');
                return true;
            }
            setField(el, o.value);
            said = optLabel(o);
        } else if (el.type === 'url') {
            const u = V.url(val);
            if (!u) {
                await speak('주소를 못 알아들었어요. 깃허브 닷컴 슬래시 다음에 아이디를 알파벳으로 불러 주세요');
                return true;
            }
            setField(el, u);
            said = u;
        } else if (el.type === 'checkbox' || el.type === 'radio') {
            const yn = V.yesno(val);
            if (!yn) return false;
            if (el.checked !== (yn === 'yes')) el.click();
            said = yn === 'yes' ? '선택' : '해제';
        } else {
            if (el.name === 'cert_name') val = V.certName(val);
            said = el.list ? V.closest(val, [...el.list.options].map(o => o.value)) : val;
            setField(el, said);
        }
        await speak(said === null ? ctx + name + ' 입력했어요' : ctx + name + ', ' + said);
        return true;
    }

    function fieldName(el) {
        if (el.dataset.voiceName) return el.dataset.voiceName;
        const lab = el.id && document.querySelector('label[for="' + el.id + '"]');
        if (lab) return labelText(lab);
        return el.placeholder || el.getAttribute('aria-label') || '입력칸';
    }

    function dictRoots() {
        const roots = [document.getElementById('main')];
        const modal = document.querySelector('.modal.show');
        if (modal) roots.push(modal);
        return roots;
    }

    function dictTargets() {
        const sel = 'textarea, input[type=text], input[type=search], input:not([type])';
        const seen = new Set();
        const out = [];
        dictRoots().forEach(root => {
            root.querySelectorAll(sel).forEach(el => {
                if (seen.has(el) || el.inputMode === 'numeric' || el.disabled || el.readOnly || !visible(el)) return;
                seen.add(el);
                out.push(el);
            });
        });
        return out;
    }

    function onManualEdit(e) {
        if (e.isTrusted && dict) dict.stack = [];
    }

    function resetDictTimer() {
        if (!dict) return;
        clearTimeout(dict.timer);
        // 자소서는 생각하며 말하므로 무음 허용 시간을 길게 둠
        dict.timer = setTimeout(() => endDict('받아쓰기를 끝낼게요'), 30000);
    }

    function endDict(msg, keepMic) {
        if (!dict) return;
        clearTimeout(dict.timer);
        dict.el.classList.remove('dictating');
        dict.el.removeEventListener('input', onManualEdit);
        dict.el.removeEventListener('keydown', onDictKey);
        dict.btn.classList.remove('dictating');
        dict.btn.setAttribute('aria-pressed', 'false');
        dict = null;
        armedUntil = 0;
        if (!keepMic && !alwaysOn && !waiter) closeMic();
        if (msg) speak(msg);
        else setStatus(alwaysOn ? '대기 중' : '');
    }

    async function beginDict(el, btn) {
        if (!await ensureMic()) return;
        if (dict) endDict();
        dict = { el, btn, stack: [], queue: [] };
        // 분류 모델 미수신 시 규칙만으로 처리
        if (!intentModel) fetch('/static/js/dict-intent.json?v=3').then(r => r.ok ? r.json() : null).then(m => { intentModel = m; }).catch(() => {});
        el.classList.add('dictating');
        btn.classList.add('dictating');
        btn.setAttribute('aria-pressed', 'true');
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        el.addEventListener('input', onManualEdit);
        el.addEventListener('keydown', onDictKey);
        resetDictTimer();
        await speak(fieldName(el) + ', 말씀하세요');
    }

    function makeDictBtn(el) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dict-btn';
        btn.setAttribute('aria-label', '받아쓰기');
        btn.setAttribute('aria-pressed', 'false');
        btn.innerHTML = '<i class="fas fa-microphone" aria-hidden="true"></i>';
        btn.addEventListener('click', () => toggleDict(el, btn));
        el.after(btn);
        return btn;
    }

    function toggleDict(el, btn) {
        if (dict && dict.el === el) return endDict('받아쓰기를 끝낼게요');
        if (dict) endDict();
        return start(() => beginDict(el, btn));
    }

    function injectDictButtons() {
        if (!cfg.head_mouse && !alwaysOn && sessionStorage.getItem(SS_ON) !== '1') return;
        dictTargets().forEach(el => {
            const next = el.nextElementSibling;
            if (next && next.classList.contains('dict-btn')) return;
            makeDictBtn(el);
        });
    }

    function removeDictButtons() {
        document.querySelectorAll('.dict-btn').forEach(btn => {
            if (dict && btn === dict.btn) return;
            btn.remove();
        });
    }

    async function dictateCmd(arg) {
        const targets = dictTargets();
        if (!targets.length) return speak('받아쓸 칸이 없어요');
        let el;
        if (arg) {
            el = await pick(arg, targets, fieldName);
            if (!el) return speak(arg + ' 칸을 못 찾았어요');
        } else if (targets.includes(document.activeElement)) {
            el = document.activeElement;
        } else if (targets.length === 1) {
            el = targets[0];
        } else {
            el = await pick(null, targets, fieldName);
            if (!el) return;
        }
        const next = el.nextElementSibling;
        const btn = (next && next.classList.contains('dict-btn')) ? next : makeDictBtn(el);
        return beginDict(el, btn);
    }

    function dictInsert(text) {
        const t = V.punct(text);
        if (!t.trim()) return;
        const el = dict.el;
        const cur = el.value;
        const piece = (!cur || /[\s\n]$/.test(cur) ? '' : ' ') + t;
        setField(el, cur + piece);
        dict.stack.push(piece);
        setStatus(t);
        resetDictTimer();
    }

    function dictUndo() {
        if (!dict.stack.length) return speak('지울 게 없어요');
        const piece = dict.stack.pop();
        const el = dict.el;
        setField(el, el.value.slice(0, el.value.length - piece.length));
        resetDictTimer();
    }

    function dictClearSentence() {
        setField(dict.el, V.dropSentence(dict.el.value));
        dict.stack = [];
        resetDictTimer();
    }

    async function dictClearAll() {
        clearTimeout(dict.timer);
        const a = await ask('전부 지울까요?');
        if (!dict) return;
        if (a && V.yesno(a) === 'yes') {
            setField(dict.el, '');
            dict.stack = [];
        }
        resetDictTimer();
    }

    async function dictFix() {
        clearTimeout(dict.timer);
        setField(dict.el, V.dropSentence(dict.el.value));
        dict.stack = [];
        await speak('마지막 문장을 지웠어요. 다시 말씀하세요');
        resetDictTimer();
    }

    async function dictAsk(raw, label) {
        clearTimeout(dict.timer);
        const a = await ask(label === 'fix' ? '마지막 문장을 다시 쓸까요?' : '방금 말씀을 본문에 넣을까요?');
        if (!dict) return;
        const yes = a && V.yesno(a) === 'yes';
        if (label === 'fix') return yes ? dictFix() : dictInsert(raw);
        if (yes) return dictInsert(raw);
        await speak('넣지 않았어요');
        resetDictTimer();
    }

    // 띄어쓰기가 달라도 찾을 수 있도록 글자 사이 공백을 허용함. 여러 곳이 일치하면 마지막 항목을 대상으로 함
    function dictReplace(from, to) {
        const pat = from.replace(/\s+/g, '').split('').map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
        const hits = [...dict.el.value.matchAll(new RegExp(pat, 'g'))];
        if (!hits.length) {
            resetDictTimer();
            return speak(V.josa(from, '을', '를') + ' 못 찾았어요');
        }
        const h = hits[hits.length - 1];
        const v = dict.el.value;
        setField(dict.el, v.slice(0, h.index) + to + v.slice(h.index + h[0].length));
        dict.stack = [];
        resetDictTimer();
        return speak(V.josa(from, '을', '를') + ' ' + V.josa(to, '으로', '로') + ' 바꿨어요', true);
    }

    // 한 줄 입력칸에서 엔터는 다음 칸 이동 처리. 한글 조합 중 엔터 제외
    function onDictKey(e) {
        if (e.key !== 'Enter' || e.isComposing || dict.el.tagName === 'TEXTAREA') return;
        e.preventDefault();
        dictMove();
    }

    // 대상 미지정 시 다음 받아쓰기 칸으로 이동
    function dictMove(to) {
        const all = dictTargets();
        const next = to || all[all.indexOf(dict.el) + 1];
        if (!next) return endDict('마지막 칸이에요. 받아쓰기를 끝낼게요');
        const own = next.nextElementSibling;
        const btn = own && own.classList.contains('dict-btn') ? own : dict.btn;
        endDict(null, true);
        return start(() => beginDict(next, btn));
    }

    // 행마다 칸 이름 중복. 같은 묶음 내 칸으로 한정
    function dictSwitchTarget(raw) {
        const m = V.squash(raw).match(/^(.+?)(을|를|은|는)?(말할[게께]|말하기|입력할[게께]|쓸[게께]|적을게|작성할게)(요)?$/);
        if (!m) return null;
        const g = dict.el.closest('[role=group]') || document;
        return dictTargets().find(el => el !== dict.el && g.contains(el) && V.squash(fieldName(el)) === m[1]) || null;
    }

    function dictNewline() {
        if (dict.el.tagName !== 'TEXTAREA') return dictMove();
        setField(dict.el, dict.el.value + '\n');
        dict.stack.push('\n');
        resetDictTimer();
    }

    async function dictRead() {
        clearTimeout(dict.timer);
        const v = dict.el.value;
        await speak(v || '비어 있어요', true);
        if (!dict) return;
        resetDictTimer();
    }

    async function pickSendButton(el) {
        const form = el.form;
        let cands;
        if (form) {
            cands = [...form.querySelectorAll('button, input[type=submit]')]
                .filter(b => !b.disabled && visible(b) && (b.tagName === 'INPUT' || !b.type || b.type === 'submit'));
        } else {
            cands = [];
            let node = el.parentElement;
            while (node && !cands.length && !node.matches('.modal, #main')) {
                const btn = [...node.children].find(c => c.tagName === 'BUTTON' && !c.classList.contains('dict-btn') && !c.disabled && visible(c));
                if (btn) cands.push(btn);
                node = node.parentElement;
            }
        }
        return pick(null, cands, btnLabel);
    }

    async function dictSend() {
        const el = dict.el;
        if (!el.value.trim()) return speak('내용이 없어요');
        clearTimeout(dict.timer);
        const btn = await pickSendButton(el);
        if (!dict) return;
        if (!btn) {
            resetDictTimer();
            return speak('보낼 버튼을 못 찾았어요');
        }
        const label = btnLabel(btn);
        const q = el.value + '. ' + (label ? label + ' 할까요?' : '보낼까요?');
        const a = await ask(q);
        if (!dict) return;
        if (a && V.yesno(a) === 'yes') {
            endDict();
            btn.click();
        } else {
            await speak('보내지 않았어요');
            resetDictTimer();
        }
    }

    async function dictHeard(raw) {
        if (!document.body.contains(dict.el) || !visible(dict.el)) {
            endDict();
            return heard(raw);
        }
        if (V.isJunk(raw)) return;
        const wake = V.stripWake(raw);
        if (wake !== null) {
            endDict(null, true);
            return heard(raw);
        }
        // 본문 뒤에 이어 말한 명령 분리. 앞부분 입력 후 명령만 다시 처리
        const parts = V.sentences(raw);
        const tail = parts.length > 1 ? parts[parts.length - 1] : '';
        const ti = tail && intentModel && V.intent(tail, intentModel);
        if (tail && (V.dictCmd(tail) || V.replaceCmd(tail) || (ti && ['fix', 'cmd'].includes(ti.label) && ti.p >= 0.9))) {
            dictInsert(raw.slice(0, raw.lastIndexOf(tail)));
            return dictHeard(tail);
        }
        const c = V.dictCmd(raw);
        if (c === 'undo') return dictUndo();
        if (c === 'sentence') return dictClearSentence();
        if (c === 'clear') return dictClearAll();
        if (c === 'newline') return dictNewline();
        if (c === 'read') return dictRead();
        if (c === 'send') return dictSend();
        if (c === 'end') return endDict('받아쓰기를 끝낼게요');
        if (c === 'fix') return dictFix();
        if (c === 'next') return dictMove();
        const to = dictSwitchTarget(raw);
        if (to) return dictMove(to);
        // 한 줄 입력칸은 칸 이름으로 시작 시 해당 칸 입력 명령 처리. 여러 줄 칸은 본문 가능성으로 제외
        if (dict.el.tagName === 'INPUT' && V.splitLabel(raw, labelNames())) {
            endDict(null, true);
            return start(() => run(raw));
        }
        const r = V.replaceCmd(raw);
        if (r) return dictReplace(r.from, r.to);
        // 규칙에 없는 고치기 요청과 시스템에 하는 말 구분. 확신이 낮으면 확인 후 처리
        const it = intentModel && V.intent(raw, intentModel);
        if (it && it.label === 'fix' && it.p >= 0.9) return dictFix();
        if (it && ['fix', 'meta'].includes(it.label) && it.p >= 0.6) return dictAsk(raw, it.label);
        if (V.cmdLike(raw)) {
            endDict(null, true);
            return start(() => run(raw));
        }
        dictInsert(raw);
    }

    function scrollPage(dir) {
        const h = innerHeight * 0.8;
        if (dir === 'top') scrollTo({ top: 0, behavior: 'smooth' });
        else if (dir === 'bottom') scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
        else scrollBy({ top: dir === 'up' ? -h : h, behavior: 'smooth' });
        setStatus(alwaysOn ? '대기 중' : '');
    }

    // 목록 페이지를 이동함. 목록이 없는 화면에서 이전 페이지 명령은 뒤로 가기로 처리함
    async function pageMove(dir) {
        const a = document.querySelector('.pagination a[aria-label="' + (dir === 'next' ? '다음' : '이전') + ' 페이지"]');
        if (a && !a.closest('.disabled')) {
            await speak(dir === 'next' ? '다음 페이지로 갈게요' : '이전 페이지로 갈게요');
            location.href = a.href;
        } else if (dir === 'prev' && !a) {
            await speak('이전 화면으로 갈게요');
            history.back();
        } else {
            speak(dir === 'next' ? '마지막 페이지예요' : '첫 페이지예요');
        }
    }

    async function search(q) {
        if (await nav(q, true)) return;
        const box = document.querySelector('#main input[type=search], #main input[name=q]');
        if (box && box.form) {
            box.value = q;
            await speak(q + ' 검색할게요');
            return box.form.requestSubmit();
        }
        if (!navLinks().some(l => new URL(l.href).pathname === '/jobs')) return speak('검색할 곳이 없어요');
        await speak(q + ' 공고를 찾을게요');
        location.href = '/jobs?q=' + encodeURIComponent(q);
    }

    // 저장 방식을 버튼 클릭과 동일하게 유지하도록 테마 버튼을 누름
    function setTheme(t) {
        const name = t === 'dark' ? '다크모드' : '라이트모드';
        if ((document.documentElement.getAttribute('data-theme') || 'light') === t) return speak('이미 ' + name + '예요');
        document.getElementById('themeToggle').click();
        return speak(name + '로 바꿨어요');
    }

    async function logout() {
        const a = await ask('로그아웃할까요?', true);
        if (a && V.yesno(a) === 'yes') location.href = '/logout';
        else speak('로그아웃하지 않았어요');
    }

    // quiet: 호출어 없는 발화임. 인식하지 못한 경우 안내를 생략함
    // viaModel: 모델 결과로 만든 문장임. 재요청 반복 방지
    async function run(cmd, quiet, viaModel) {
        setStatus('"' + cmd + '"');
        const c = V.classify(cmd);
        if (c.kind === 'stop' || c.kind === 'cancel') return stop();
        for (const fn of pageCmds) {
            if (await fn(cmd)) return;
        }
        if (c.kind === 'where') return speak(whereText());
        if (c.kind === 'theme') return setTheme(c.arg);
        if (c.kind === 'help') return speak(HELP_ALL);
        if (c.kind === 'voiceoff') return setAlways(false);
        if (c.kind === 'back') {
            await speak('이전 화면으로 갈게요');
            return history.back();
        }
        if (c.kind === 'reload') return location.reload();
        if (c.kind === 'logout') return logout();
        if (c.kind === 'page') return pageMove(c.arg);
        if (c.kind === 'scroll') return scrollPage(c.arg);
        // 메뉴명과 일치하면 메뉴 이동을 우선함
        if (c.kind === 'search') return await nav(cmd, true) || search(c.arg);
        if (c.kind === 'read') return readScreen();
        if (c.kind === 'dictate') return dictateCmd(c.arg);
        if (c.kind === 'apply') {
            if (await press('지원하기', true)) return;
            const ans = await ask('지원은 공고를 연 다음에 할 수 있어요. 채용정보로 갈까요?', true);
            if (ans && V.yesno(ans) === 'yes') return await nav('채용정보', true) || speak('채용정보 메뉴를 못 찾았어요');
            return speak('이동하지 않았어요');
        }
        // 입력칸 이름이면 해당 칸으로 이동함
        if (c.kind === 'nav') return await fill(c.arg) || await nav(c.arg) || speak(c.arg + ' 메뉴를 못 찾았어요');
        if (c.kind === 'click') return await press(c.arg) || speak(c.arg + ' 버튼을 못 찾았어요');
        // 동사 없는 문장은 메뉴명 완전일치, 버튼 라벨 완전일치, 라벨 값 순으로 처리함
        if (await nav(c.arg, true) || await press(c.arg, true) || await fill(c.arg)) return;
        for (const fn of lateCmds) {
            if (await fn(c.arg)) return;
        }
        // 값만 말한 경우 커서가 있는 칸에 입력함
        const cur = document.activeElement;
        let val = V.valueText(c.arg);
        if (cur && cur.name === 'cert_name') val = V.certName(val);
        const chat = quiet && CHAT.test(V.squash(val));
        if (val && !chat && cur && cur.closest('#main') && cur.matches('input[type=text], input:not([type]), input[type=search]')) {
            const said = cur.list ? V.closest(val, [...cur.list.options].map(o => o.value)) : val;
            setField(cur, said);
            return speak(fieldName(cur) + ', ' + said);
        }
        if (quiet) {
            setStatus(alwaysOn ? '대기 중' : '');
            return false;
        }
        // 메뉴명과 부분적으로만 일치하면 확인 후 이동함
        if (await nav(c.arg, false, true)) return;
        const alt = !viaModel && modelCmd(await nlu(cmd), cmd);
        if (alt) return run(alt, false, true);
        return speak(HELP);
    }

    // 규칙 미인식 발화만 모델 해석 요청. 서버 미설정, 시간 초과 시 none 반환
    async function nlu(cmd) {
        const uniq = a => [...new Set(a.filter(Boolean))];
        const body = {
            text: cmd,
            sections: uniq([...document.querySelectorAll('#main fieldset[id^="sec-"] > legend')].map(l => l.textContent.replace(/[\s/]/g, ''))),
            fields: uniq(labelNames()),
            buttons: uniq(clickables().map(btnLabel)),
            menus: uniq(navLinks().map(l => l.label)),
        };
        try {
            const res = await fetch('/api/nlu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return res.ok ? await res.json() : null;
        } catch (e) {
            return null;
        }
    }

    // 이력서 대상 동작, 매칭 제안 응답의 target별 실행 문구임
    const RESUME_ACT_VERB = { 수정: '수정해줘', 삭제: '삭제해줘', 복사: '복사해줘', 보기: '보여줘', 대표: '기본으로 설정해줘' };
    const PROPOSAL_VERB = { 수락: '수락해줘', 거절: '거절해줘' };
    const A11Y_SENTENCE = {
        글자크게: '글자 크게 해줘', 글자보통: '글자 보통으로 해줘',
        고대비: '고대비로 해줘', 고대비끄기: '고대비 해제해줘',
        쉬운화면: '쉬운 화면으로 해줘', 쉬운화면끄기: '쉬운 화면 해제해줘',
        다크모드: '다크모드로 해줘', 라이트모드: '라이트모드로 해줘',
    };

    // 모델 결과를 규칙 문장으로 변환하여 기존 처리 경로를 재사용함
    function modelCmd(r, cmd) {
        if (!r) return null;
        const t = r.target, v = r.value;
        const n = r.ord === -1 ? '마지막 ' : r.ord > 0 ? r.ord + '번째 ' : '';
        switch (r.action) {
            case 'nav': return t + ' 열어줘';
            case 'click': return t + ' 눌러줘';
            case 'focus': return t;
            case 'fill': return t && v ? t + ' ' + v : null;
            case 'open_section': return t + ' 열어줘';
            case 'add_row': return t + ' 추가';
            case 'fill_row': return v ? t + '에 ' + v + ' 입력해줘' : null;
            case 'delete_row': return (n + t + ' ' + v).trim() + ' 삭제해줘';
            case 'edit_row': return v ? (n + t + ' ' + r.field).trim() + ' ' + V.josa(v, '으로', '로') + ' 바꿔줘' : null;
            case 'ask_fields': return t + ' 항목 뭐 있어';
            case 'dictate': return t === '내용' ? '내용 말할게' : t + ' 작성';
            // 상담 분야, 방법은 원문에서 추출하도록 원문 유지
            case 'consult_request': return cmd + ' 상담 신청';
            case 'send_message': return cmd + ' 메시지 보내줘';
            case 'import_section': return '예전 이력서 ' + t + ' 불러와줘';
            case 'job_search': return ((t === '맞춤' ? '맞춤 ' : '') + v + ' 공고 찾아줘').replace(/\s+/g, ' ').trim();
            case 'open_item': return n ? (n + '열어줘').trim() : null;
            case 'read_item': return n ? (n + '읽어줘').trim() : null;
            case 'bookmark': return '이 공고 저장해줘';
            case 'resume_new': return '새 이력서 만들어줘';
            case 'resume_copy': return '이전 이력서랑 똑같이 해줘';
            case 'resume_act': {
                const verb = RESUME_ACT_VERB[t];
                const who = v || n.trim();
                return verb ? (who ? who + ' ' : '') + '이력서 ' + verb : null;
            }
            case 'status_read': return '지원 현황 알려줘';
            case 'withdraw': return ((v || n.trim()) + ' 지원 취소해줘').trim();
            case 'proposal_respond': {
                const who = v || n.trim();
                return (who ? who + ' ' : '') + '제안 ' + (PROPOSAL_VERB[t] || '수락해줘');
            }
            case 'schedule_read': return (v ? v + ' ' : '') + '일정 알려줘';
            case 'inbox_read': return t === '알림' ? '알림 읽어줘' : '새 메시지 읽어줘';
            case 'a11y_set': return A11Y_SENTENCE[t] || null;
        }
        return null;
    }

    function talk() {
        if (waiter) return;
        start(async () => {
            const t = await ask('말씀하세요');
            if (t) await run(t);
        });
    }

    async function setAlways(on, silent) {
        if (on && !await ensureMic()) {
            sessionStorage.removeItem(SS_ON);
            return;
        }
        alwaysOn = on;
        sessionStorage.setItem(SS_ON, on ? '1' : '');
        // 계정에 저장하여 새 탭이나 재로그인 시에도 켜진 상태를 유지함
        if (!!cfg.voice_auto !== on) document.dispatchEvent(new CustomEvent('voice:auto', { detail: on }));
        onBtn.setAttribute('aria-pressed', String(on));
        mic.setAttribute('aria-pressed', String(on));
        mic.firstElementChild.className = 'fas ' + (on ? 'fa-microphone' : 'fa-microphone-slash');
        if (!on) {
            armedUntil = 0;
            if (!waiter && !dict) closeMic();
            if (!cfg.head_mouse) removeDictButtons();
        }
        if (!actx || actx.state !== 'suspended') setStatus(on ? '대기 중' : '');
        injectDictButtons();
        if (silent) return;
        const first = on && !localStorage.getItem(LS_GUIDED);
        if (first) localStorage.setItem(LS_GUIDED, '1');
        await speak(!on ? '음성을 껐어요' : first ? '음성을 켰어요. 하이원이라고 먼저 불러 주세요' : '음성을 켰어요');
        // 켠 직후 첫 발화는 호출어 없이 수신함
        if (on) {
            armedUntil = Date.now() + 8000;
            armedQuiet = false;
        }
    }

    onBtn.addEventListener('click', () => setAlways(!alwaysOn));
    mic.addEventListener('click', () => setAlways(!alwaysOn));
    document.getElementById('a11yVoiceTalk').addEventListener('click', talk);
    document.getElementById('a11yVoiceRead').addEventListener('click', () => start(readScreen));

    document.addEventListener('keydown', e => {
        if (e.altKey && e.code === 'KeyV') {
            e.preventDefault();
            setAlways(!alwaysOn);
        } else if (e.altKey && e.code === 'KeyR') {
            e.preventDefault();
            start(readScreen);
        } else if (e.key === 'Escape') {
            stop();
        }
    });

    document.addEventListener('a11y:change', e => {
        cfg[e.detail.key] = e.detail.val;
    });

    // 응시하거나 클릭한 글 한 덩어리만 읽음. 버튼, 링크는 기본 동작을 유지함
    function readBox(el) {
        if (waiter || inflight) return;
        if (!el.closest('#main') || el.closest('a, button, input, select, textarea, label, [role=button]')) return;
        const box = el.closest('p, li, td, th, h1, h2, h3, h4, h5, dd, dt') || el;
        const text = box.textContent.replace(/\s+/g, ' ').trim();
        if (text) speak(text.slice(0, 200), true);
    }

    window.addEventListener('hm:dwell', e => {
        if (cfg.dwell_read) readBox(e.detail);
    });

    document.addEventListener('click', e => {
        if (cfg.click_read && e.target instanceof Element) readBox(e.target);
    });

    window.addEventListener('pagehide', () => {
        closeMic();
        cutAudio();
    });

    window.Voice = {
        ask: (q, enterYes) => new Promise(res => start(async () => res(await ask(q, enterYes)))),
        pick: (els, labelOf) => new Promise(res => start(async () => res(await pick(null, els, labelOf)))),
        dictate: toggleDict,
        speak,
        stop,
        // free: 호출어 없이 처리할 발화를 판별함
        onCommand: (fn, free) => {
            pageCmds.push(fn);
            if (free) freeCmds.push(free);
        },
        onLate: fn => lateCmds.push(fn),
    };

    // 이 탭에서 끈 경우('') 계정 설정보다 우선함
    const ss = sessionStorage.getItem(SS_ON);
    if (ss === null ? cfg.voice_auto : ss === '1') setAlways(true, true);

    let dictScanTimer = null;
    new MutationObserver(muts => {
        if (muts.every(m => statusEl.contains(m.target))) return;
        clearTimeout(dictScanTimer);
        dictScanTimer = setTimeout(injectDictButtons, 300);
    }).observe(document.body, { childList: true, subtree: true });
    injectDictButtons();
})();
