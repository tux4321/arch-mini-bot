window.onerror = function(msg) {
    const st = document.getElementById("loader-status");
    if (st) { st.style.color = "#f85149"; st.textContent = "Ошибка JS: " + msg; }
};
window.onunhandledrejection = function(e) {
    const st = document.getElementById("loader-status");
    if (st) { st.style.color = "#f85149"; st.textContent = "Ошибка Wasm/RAM: " + (e.reason?.message || e.reason); }
};

(function loadTgSdk() {
    const s = document.createElement("script");
    s.src = "https://" + ["telegram", "org"].join(".") + "/js/telegram-web-app.js";
    s.onload = initTelegram;
    document.head.appendChild(s);
})();

let tg = null;
function initTelegram() {
    tg = window.Telegram?.WebApp;
    if (tg) {
        tg.ready();
        tg.expand();
        if (tg.disableVerticalSwipes) {
            tg.disableVerticalSwipes();
        }
    }
}

function triggerHaptic(style = "light") {
    if (tg?.HapticFeedback) {
        tg.HapticFeedback.impactOccurred(style);
    }
}

function showToast(msg) {
    const badge = document.getElementById("status-badge");
    const oldText = "● Arch Linux 32-bit";
    badge.textContent = msg;
    badge.style.color = "#58a6ff";
    setTimeout(() => {
        badge.textContent = oldText;
        badge.style.color = "#3fb950";
    }, 2000);
}

const DB_NAME = "LinuxMiniAppCache";
const STORE_NAME = "images";
const CACHE_NAME = "arch-iso-cache-v1";
const IMAGE_URL = "assets/arch32.iso";
const STATE_KEY = "alpine_checkpoint_v1";

function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function dbGet(key) {
    const db = await openDB();
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
    });
}

async function dbPut(key, value) {
    const db = await openDB();
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve();
    });
}

async function loadImageWithProgress(url, onProgress) {
    if ("caches" in window) {
        try {
            const cache = await caches.open(CACHE_NAME);
            const cachedResp = await cache.match(url);
            if (cachedResp) {
                onProgress(100, "Чтение образа из памяти телефона...");
                return await cachedResp.arrayBuffer();
            }
        } catch (e) {}
    }

    onProgress(0, "Скачивание образа Alpine Linux...");
    const response = await fetch(url);
    if (!response.ok) throw new Error("Не удалось скачать образ ОС");

    const contentLength = +response.headers.get("Content-Length") || 50 * 1024 * 1024;
    const reader = response.body.getReader();
    let receivedLength = 0;
    const chunks = [];

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        receivedLength += value.length;
        const percent = Math.min(99, Math.round((receivedLength / contentLength) * 100));
        onProgress(percent, `Загрузка ОС: ${percent}% (${(receivedLength / 1024 / 1024).toFixed(1)} МБ)`);
    }

    const fullBuffer = new Uint8Array(receivedLength);
    let position = 0;
    for (const chunk of chunks) {
        fullBuffer.set(chunk, position);
        position += chunk.length;
    }

    onProgress(99, "Сохранение в кэш...");
    if ("caches" in window) {
        try {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(url, new Response(fullBuffer.buffer));
        } catch (e) {}
    }

    return fullBuffer.buffer;
}
let emulator = null;

async function loadSplitState(parts, onProgress) {
    const buffers = [];
    let totalBytes = 0;
    const totalExpected = 206 * 1024 * 1024;
    let loadedAll = 0;

    for (let i = 0; i < parts.length; i++) {
        const res = await fetch(parts[i]);
        if (!res.ok) throw new Error(`Не найден файл ${parts[i]}`);
        const reader = res.body.getReader();
        const chunks = [];
        let partBytes = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            partBytes += value.length;
            loadedAll += value.length;
            const percent = Math.min(98, Math.round((loadedAll / totalExpected) * 100));
            const mb = (loadedAll / 1024 / 1024).toFixed(1);
            onProgress(percent, `Загрузка снимка (${i + 1}/${parts.length}): ${percent}% (${mb} МБ)`);
        }

        const partBuf = new Uint8Array(partBytes);
        let pos = 0;
        for (const c of chunks) {
            partBuf.set(c, pos);
            pos += c.length;
        }
        buffers.push(partBuf);
        totalBytes += partBytes;
    }

    onProgress(99, "Сборка и распаковка системы...");
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const b of buffers) {
        merged.set(b, offset);
        offset += b.byteLength;
    }
    return merged.buffer;
}

async function startLinux() {
    const statusEl = document.getElementById("loader-status");
    const fillEl = document.getElementById("progress-fill");

    try {
        const parts = [
            "assets/arch_state.part00",
            "assets/arch_state.part01",
            "assets/arch_state.part02"
        ];
        const stateBuffer = await loadSplitState(parts, (percent, text) => {
            fillEl.style.width = `${percent}%`;
            statusEl.textContent = text;
        });

        statusEl.textContent = "Запуск виртуальной машины x86...";
        fillEl.style.width = "100%";

        const isMobile = (tg && ["android", "ios"].includes(tg.platform)) || (!tg?.platform && window.matchMedia("(pointer: coarse)").matches);

        emulator = new V86({
            wasm_path: "assets/v86.wasm",
            memory_size: (isMobile ? 512 : 1024) * 1024 * 1024,
            vga_memory_size: 8 * 1024 * 1024,
            screen_container: document.getElementById("screen-container"),
            bios: { url: "assets/seabios.bin" },
            vga_bios: { url: "assets/vgabios.bin" },
            initial_state: { buffer: stateBuffer },
            network_relay_url: "wss://relay.widgetry.org/",
            autostart: true,
        });

        emulator.add_listener("emulator-ready", () => {
            document.getElementById("loader-screen").style.display = "none";
            fitScreenToDevice();
        });

    } catch (err) {
        statusEl.style.color = "#f85149";
        statusEl.textContent = `Ошибка: ${err.message}`;
    }
}

function fitScreenToDevice() {
    const appContainer = document.getElementById("app-container");
    const viewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const viewportWidth = window.visualViewport ? window.visualViewport.width : window.innerWidth;
    appContainer.style.height = `${viewportHeight}px`;

    const textScreen = document.getElementById("v86-text-screen");
    if (textScreen) {
        const targetWidth = 680;
        if (viewportWidth < targetWidth) {
            const scale = (viewportWidth - 12) / targetWidth;
            textScreen.style.transform = `scale(${scale})`;
        } else {
            textScreen.style.transform = "scale(1)";
        }
    }
}

if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", fitScreenToDevice);
}
window.addEventListener("resize", fitScreenToDevice);

document.getElementById("btn-save").addEventListener("click", async () => {
    if (!emulator) return;
    triggerHaptic("medium");
    showToast("⏳ Сохранение точки...");
    try {
        const stateBuffer = await emulator.save_state();
        await dbPut(STATE_KEY, stateBuffer);
        showToast("✅ Точка сохранена!");
    } catch (e) {
        showToast("❌ Ошибка сохранения");
    }
});

document.getElementById("btn-restore").addEventListener("click", async () => {
    if (!emulator) return;
    triggerHaptic("medium");
    const savedState = await dbGet(STATE_KEY);
    if (!savedState) {
        showToast("⚠️ Нет сохраненной точки");
        return;
    }
    try {
        await emulator.restore_state(savedState);
        showToast("⏪ Откат выполнен!");
    } catch (e) {
        showToast("❌ Ошибка отката");
    }
});

const mobileInput = document.getElementById("mobile-input");
const screenContainer = document.getElementById("screen-container");
let ctrlActive = false;
let altActive = false;

screenContainer.addEventListener("click", () => {
    if (window.matchMedia("(pointer: coarse)").matches) {
        mobileInput.focus();
    } else if (emulator) {
        emulator.lock_mouse();
    }
});

document.getElementById("btn-keyboard").addEventListener("click", () => {
    triggerHaptic();
    mobileInput.focus();
});

mobileInput.addEventListener("input", (e) => {
    if (!emulator) return;
    const text = e.target.value;
    if (text) {
        sendTextToVM(text);
        e.target.value = "";
    }
});

mobileInput.addEventListener("keydown", (e) => {
    if (!emulator) return;
    if (e.key === "Backspace") {
        emulator.keyboard_send_scancodes([0x0E, 0x8E]);
    } else if (e.key === "Enter") {
        emulator.keyboard_send_scancodes([0x1C, 0x9C]);
    }
});

const btnCtrl = document.getElementById("mod-ctrl");
const btnAlt = document.getElementById("mod-alt");

btnCtrl.addEventListener("click", () => {
    triggerHaptic();
    ctrlActive = !ctrlActive;
    btnCtrl.classList.toggle("active", ctrlActive);
});

btnAlt.addEventListener("click", () => {
    triggerHaptic();
    altActive = !altActive;
    btnAlt.classList.toggle("active", altActive);
});

const SCANCODES = {
    "Escape": [0x01, 0x81],
    "Tab": [0x0F, 0x8F],
    "Enter": [0x1C, 0x9C],
    "ArrowUp": [0xE0, 0x48, 0xE0, 0xC8],
    "ArrowDown": [0xE0, 0x50, 0xE0, 0xD0],
    "ArrowLeft": [0xE0, 0x4B, 0xE0, 0xCB],
    "ArrowRight": [0xE0, 0x4D, 0xE0, 0xCD]
};

document.querySelectorAll("#mobile-toolbar button").forEach(btn => {
    btn.addEventListener("click", () => {
        if (!emulator) return;
        triggerHaptic();

        const key = btn.dataset.key;
        const char = btn.dataset.char;

        if (key && SCANCODES[key]) {
            emulator.keyboard_send_scancodes(SCANCODES[key]);
        } else if (char) {
            emulator.keyboard_send_text(char);
        }
        mobileInput.focus();
    });
});

function sendTextToVM(text) {
    for (const char of text) {
        if (ctrlActive) {
            const code = char.toUpperCase().charCodeAt(0);
            if (code >= 65 && code <= 90) {
                emulator.keyboard_send_scancodes([0x1D]);
                emulator.keyboard_send_text(char.toLowerCase());
                emulator.keyboard_send_scancodes([0x9D]);
            }
            ctrlActive = false;
            btnCtrl.classList.remove("active");
        } else {
            emulator.keyboard_send_text(char);
        }
    }
}

document.getElementById("btn-paste").addEventListener("click", async () => {
    triggerHaptic();
    if (!emulator) return;
    try {
        const text = await navigator.clipboard.readText();
        if (text) {
            for (const ch of text) {
                emulator.keyboard_send_text(ch);
                await new Promise(r => setTimeout(r, 8));
            }
        }
    } catch {
        alert("Разрешите доступ к буферу обмена в настройках браузера");
    }
});

document.getElementById("btn-reset").addEventListener("click", () => {
    triggerHaptic();
    if (emulator && confirm("Перезагрузить виртуальную машину с нуля?")) {
        emulator.restart();
    }
});

window.addEventListener("DOMContentLoaded", startLinux);
