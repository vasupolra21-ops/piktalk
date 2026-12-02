// ═══════════════════════════════════════════════════════════════
// PERSISTENT CACHESTORAGE FOR INSTANT OFFLINE/COLD MODEL LOADING
// ═══════════════════════════════════════════════════════════════
const _origFetch = window.fetch;
window.fetch = async function(...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
    if (url && url.includes('@vladmandic/face-api/model') && typeof caches !== 'undefined') {
        try {
            const cache = await caches.open('piktalk-face-models-v2');
            const match = await cache.match(url);
            if (match) return match.clone();
            const res = await _origFetch.apply(this, args);
            if (res && res.status === 200) {
                cache.put(url, res.clone()).catch(() => {});
            }
            return res;
        } catch(e) {
            return _origFetch.apply(this, args);
        }
    }
    return _origFetch.apply(this, args);
};

// ─────────────────────────────────────────────────────────────
// Device helpers
const _isIOSDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const _isMobileUA = () => /Mobi|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// ─────────────────────────────────────────────────────────────
// SOUND MANAGER — respects device silent/mute state & unlocks iOS audio
// ─────────────────────────────────────────────────────────────
const SoundManager = (() => {
    let _unlocked = false;

    function isSoundEnabled() {
        const pref = localStorage.getItem('piktalk_sound_enabled');
        return pref === null ? true : pref === 'true';
    }

    function setSoundEnabled(enabled) {
        localStorage.setItem('piktalk_sound_enabled', enabled ? 'true' : 'false');
    }

    function unlock(audioEl) {
        if (_unlocked || !audioEl) return;
        _unlocked = true;
        try {
            const wasMuted = audioEl.muted;
            audioEl.muted = true;
            const p = audioEl.play();
            if (p && typeof p.then === 'function') {
                p.then(() => {
                    audioEl.pause();
                    audioEl.currentTime = 0;
                    audioEl.muted = wasMuted;
                }).catch(() => {
                    audioEl.muted = wasMuted;
                    _unlocked = false;
                });
            }
        } catch (e) {
            _unlocked = false;
        }
    }

    async function play(audioEl) {
        if (!isSoundEnabled()) return;
        if (document.hidden) return;
        if (!audioEl) return;

        try {
            audioEl.currentTime = 0;
            const p = audioEl.play();
            if (p !== undefined) {
                await p;
            }
        } catch(e) {
            // Audio play prevented or muted
        }
    }

    return { play, unlock, isSoundEnabled, setSoundEnabled };
})();

// Unlock notification audio on first user tap (required on iPhone Safari)
(function setupIOSAudioUnlock() {
    const onFirstGesture = () => {
        const el = document.getElementById('msg-sound');
        if (el) SoundManager.unlock(el);
    };
    document.addEventListener('touchstart', onFirstGesture, { once: true, passive: true });
    document.addEventListener('click', onFirstGesture, { once: true, passive: true });
})();

// Initialize Socket.io – websocket-first with permanent auto-reconnect and zero-latency recovery
let socket;
try {
    socket = io({
        transports: ['websocket'],   // WebSocket-only: polling has a ~1MB body limit on Render's proxy which drops large file payloads
        upgrade: false,
        rememberUpgrade: false,
        autoConnect: true,
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 300,
        reconnectionDelayMax: 2000,
        randomizationFactor: 0.3,
        timeout: 20000               // Longer timeout for large file transfers
    });

    socket.on('connect', () => {
        if (currentRoomID && myNickname) {
            socket.emit('join-room', {
                roomID: currentRoomID,
                nickname: myNickname,
                profilePic: myProfilePic || null,
                userId: getFaceUserId() || null,
                password: currentRoomPassword || null
            });
        }
    });
} catch (e) {
    console.error("Socket.io initialization failed:", e);
}

// Proactive throttled reconnection on mobile tab wake / visibility change
let _lastSocketLiveCheck = 0;
function ensureSocketLive() {
    if (!socket) return;
    const now = Date.now();
    if (now - _lastSocketLiveCheck < 800) return;
    _lastSocketLiveCheck = now;
    if (!socket.connected) {
        try {
            socket.connect();
        } catch(e) {}
    }
}

// Full background wake recovery for iOS Safari & Android Chrome
function _recoverLostCameraAfterWake() {
    if (!faceScanActive || !faceScanVideoEl || !faceScanStream) return;
    const tracks = faceScanStream.getVideoTracks();
    const anyLive = tracks.some(t => t.readyState === 'live');
    if (!anyLive) {
        startFaceScanFlow(faceScanIsSettings, faceScanIsReScan);
    } else if (faceScanVideoEl.paused) {
        try { faceScanVideoEl.play().catch(() => {}); } catch(e) {}
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        ensureSocketLive();
        faceScanIsProcessing = false;
        _recoverLostCameraAfterWake();
    }
});
window.addEventListener('focus', () => {
    ensureSocketLive();
    faceScanIsProcessing = false;
});
window.addEventListener('pageshow', (e) => {
    ensureSocketLive();
    faceScanIsProcessing = false;
    if (e && e.persisted) _recoverLostCameraAfterWake();
});
window.addEventListener('online', ensureSocketLive);

// Zero-delay super fast click handler for mobile and desktop (eliminates 300ms tap delay & gives instant response)
function addFastClickListener(element, handler) {
    if (!element) return;
    let touchHandled = false;
    let startX = 0, startY = 0;
    let touchMoved = false;

    element.addEventListener('touchstart', (e) => {
        if (element.disabled) return;
        if (e.touches && e.touches.length === 1) {
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            touchMoved = false;
            element.classList.add('touch-active');
        } else {
            touchMoved = true;
        }
    }, { passive: true });

    element.addEventListener('touchmove', (e) => {
        if (e.touches && e.touches.length === 1) {
            const dx = Math.abs(e.touches[0].clientX - startX);
            const dy = Math.abs(e.touches[0].clientY - startY);
            if (dx > 14 || dy > 14) {
                touchMoved = true;
                element.classList.remove('touch-active');
            }
        }
    }, { passive: true });

    element.addEventListener('touchend', (e) => {
        element.classList.remove('touch-active');
        if (element.disabled || touchMoved) return;
        if (e.changedTouches && e.changedTouches.length === 1) {
            const dx = Math.abs(e.changedTouches[0].clientX - startX);
            const dy = Math.abs(e.changedTouches[0].clientY - startY);
            if (dx < 18 && dy < 18) {
                touchHandled = true;
                handler(e);
                setTimeout(() => { touchHandled = false; }, 380);
            }
        }
    }, { passive: true });

    element.addEventListener('touchcancel', () => {
        touchMoved = true;
        element.classList.remove('touch-active');
    }, { passive: true });

    element.addEventListener('click', (e) => {
        if (element.disabled) return;
        if (touchHandled) {
            e.preventDefault();
            return;
        }
        handler(e);
    });
}

// DOM Elements
let homeView, chatView, createRoomBtn, nicknameModal, nicknameInput, joinChatBtn, roomDisplayId, onlineStatus, messagesContainer, messageInput, sendBtn, inviteBtn, shareSection, roomLinkInput, copyBtn, leaveBtn, msgSound, emojiBtn, themeToggle, homeThemeToggle, attachBtn, imgInput, joinRoomInput, joinRoomBtn, emojiPicker, profilePicInput, avatarPreviewContainer, avatarPreviewImg, avatarPreviewIcon;
let v2tMicBtn, v2tPanel, v2tStatusText, v2tTimer, v2tLangSelect, v2tWaveformCanvas, v2tPreviewTextarea, v2tCancelBtn, v2tToggleRecBtn, v2tToggleText, v2tSendBtn;
let voiceToTextEngine;
let attachMenu, attachDocInput, attachCameraInput, attachGalleryInput, attachPollBtn, attachLocationBtn, attachAudioInput;
let pollModal, closePollBtn, pollQuestionInput, pollOptionsList, pollAddOptionBtn, pollMultipleToggle, pollSubmitBtn, pollError;
const _pollData = {};

// Settings DOM Elements
let settingsBtn, settingsModal, settingsCloseBtn, settingsNickname, settingsBioStatus, settingsRemoveFaceBtn, settingsRegisterFaceBtn;
let settingsScanContainer, settingsVideo, settingsCanvas, settingsScanStatus, settingsScanDemoBtn;
let settingsNicknameForm, settingsNicknameInput, settingsSaveNameBtn;

// Face ID Modal DOM Elements
let faceScanSection, profileSetupSection, faceVideo, faceCanvas, faceStatus, faceDetail, faceDemoBtn;

// Custom Room & Password DOM Elements
let createRoomModal, createRoomIdInput, createRoomPasswordInput, confirmCreateRoomBtn, cancelCreateRoomBtn, createRoomError, toggleCreatePasswordBtn;
let passwordModal, joinRoomPasswordInput, submitPasswordBtn, cancelPasswordBtn, joinPasswordError, toggleJoinPasswordBtn;
let roomNotFoundModal, roomNotFoundHomeBtn;
let sharePasswordArea, sharePasswordInput, copyPasswordBtn;
let _createRoomFallbackTimer = null;
let _joinRoomFallbackTimer = null;

// Reactions + Reply state
const msgReactions = {};   // msgId → { emoji → Map<socketId, nickname> }
let replyingTo = null;     // { msgId, nickname, preview } or null
let replyBarEl = null;     // the reply preview bar DOM element
let globalFullEmojiPanel = null;
let currentReactionMsgId = null;
let currentRoomUsersCount = 0;

// Voice Message (VM) DOM handles – assigned in initDOMElements()
let vmBtn, vmRecordingBar, vmCancelBtn, vmStopBtn, vmRecordingTimer;
let vmPreviewBar, vmPreviewCancelBtn, vmPreviewPlayBtn, vmProgressBar;
let vmPreviewDuration, vmSendBtn;

// Voice Message (VM) runtime state
let _vmMediaRecorder = null;
let _vmAudioChunks   = [];
let _vmTimerInterval = null;
let _vmSeconds       = 0;
let _vmRecordedBlob  = null;
let _vmPreviewAudio  = null;
let _vmPreviewPlaying = false;
let _vmAnalyser      = null;
let _vmAudioCtx      = null;
let _vmAnimFrame     = null;
let _vmStream        = null;

function safeCssEscape(str) {
    if (!str) return '';
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(str);
    }
    return String(str).replace(/["'\\]/g, '\\$&');
}

// Multi-message optimistic deduplication tracking Set
const _sentOptimisticMsgIds = new Set();
function markOptimisticMsg(msgId) {
    if (!msgId) return;
    _sentOptimisticMsgIds.add(String(msgId));
    if (_sentOptimisticMsgIds.size > 300) {
        const first = _sentOptimisticMsgIds.values().next().value;
        _sentOptimisticMsgIds.delete(first);
    }
}
function isOptimisticMsg(msgId) {
    if (!msgId) return false;
    const strId = String(msgId);
    if (_sentOptimisticMsgIds.has(strId)) {
        _sentOptimisticMsgIds.delete(strId);
        return true;
    }
    return false;
}
let _isMessageInputFocused = false; // tracks if messageInput / mobile keyboard is currently active

// AI Smart Reply variables
let aiBtn, aiRepliesBar, aiRepliesList, closeAiBtn;
const chatHistory = [];
let currentAISuggestions = [];
let currentAISuggestionsIndex = 0;
let shownIndices = new Set();
let refreshAISuggestions = null;


function initDOMElements() {
    homeView = document.getElementById('home-view');
    chatView = document.getElementById('chat-view');
    createRoomBtn = document.getElementById('create-room-btn');
    nicknameModal = document.getElementById('nickname-modal');
    nicknameInput = document.getElementById('nickname-input');
    joinChatBtn = document.getElementById('join-chat-btn');
    roomDisplayId = document.getElementById('room-display-id');
    onlineStatus = document.getElementById('online-status');
    messagesContainer = document.getElementById('messages-container');
    messageInput = document.getElementById('message-input');
    sendBtn = document.getElementById('send-btn');
    inviteBtn = document.getElementById('invite-btn');
    shareSection = document.getElementById('share-section');
    roomLinkInput = document.getElementById('room-link');
    copyBtn = document.getElementById('copy-btn');
    leaveBtn = document.getElementById('leave-btn');
    msgSound = document.getElementById('msg-sound');
    emojiBtn = document.getElementById('emoji-btn');
    themeToggle = document.getElementById('theme-toggle');
    homeThemeToggle = document.getElementById('home-theme-toggle');
    attachBtn = document.getElementById('attach-btn');
    attachMenu = document.getElementById('attach-menu');
    attachDocInput = document.getElementById('attach-doc-input');
    attachCameraInput = document.getElementById('attach-camera-input');
    attachGalleryInput = document.getElementById('attach-gallery-input');
    attachPollBtn = document.getElementById('attach-poll-btn');
    attachLocationBtn = document.getElementById('attach-location-btn');
    attachAudioInput = document.getElementById('attach-audio-input');

    // Poll Modal Elements
    pollModal = document.getElementById('poll-modal');
    closePollBtn = document.getElementById('close-poll-btn');
    pollQuestionInput = document.getElementById('poll-question-input');
    pollOptionsList = document.getElementById('poll-options-list');
    pollAddOptionBtn = document.getElementById('poll-add-option-btn');
    pollMultipleToggle = document.getElementById('poll-multiple-toggle');
    pollSubmitBtn = document.getElementById('poll-submit-btn');
    pollError = document.getElementById('poll-error');

    imgInput = attachGalleryInput || attachDocInput;
    joinRoomInput = document.getElementById('join-room-input');
    joinRoomBtn = document.getElementById('join-room-btn');
    emojiPicker = document.getElementById('emoji-picker');
    profilePicInput = document.getElementById('profile-pic-input');
    avatarPreviewContainer = document.getElementById('avatar-preview-container');
    avatarPreviewImg = document.getElementById('avatar-preview-img');
    avatarPreviewIcon = avatarPreviewContainer ? avatarPreviewContainer.querySelector('i') : null;

    // Multilingual Voice-to-Text Elements
    v2tMicBtn = document.getElementById('v2t-mic-btn');
    v2tPanel = document.getElementById('v2t-recording-panel');
    v2tStatusText = document.getElementById('v2t-status-text');
    v2tTimer = document.getElementById('v2t-timer');
    v2tLangSelect = document.getElementById('v2t-lang-select');
    v2tWaveformCanvas = document.getElementById('v2t-waveform-canvas');
    v2tPreviewTextarea = document.getElementById('v2t-preview-textarea');
    v2tCancelBtn = document.getElementById('v2t-cancel-btn');
    v2tToggleRecBtn = document.getElementById('v2t-toggle-rec-btn');
    v2tToggleText = document.getElementById('v2t-toggle-text');
    v2tSendBtn = document.getElementById('v2t-send-btn');

    // Voice Message (VM) Elements
    vmBtn               = document.getElementById('vm-btn');
    vmRecordingBar      = document.getElementById('vm-recording-bar');
    vmCancelBtn         = document.getElementById('vm-cancel-btn');
    vmStopBtn           = document.getElementById('vm-stop-btn');
    vmRecordingTimer    = document.getElementById('vm-recording-timer');
    vmPreviewBar        = document.getElementById('vm-preview-bar');
    vmPreviewCancelBtn  = document.getElementById('vm-preview-cancel-btn');
    vmPreviewPlayBtn    = document.getElementById('vm-preview-play-btn');
    vmProgressBar       = document.getElementById('vm-progress-bar');
    vmPreviewDuration   = document.getElementById('vm-preview-duration');
    vmSendBtn           = document.getElementById('vm-send-btn');

    // AI smart reply element initializations
    aiBtn = document.getElementById('ai-btn');
    aiRepliesBar = document.getElementById('ai-replies-bar');
    aiRepliesList = document.getElementById('ai-replies-list');
    closeAiBtn = document.getElementById('close-ai-btn');

    // Room ID & Password Modal Elements
    createRoomModal = document.getElementById('create-room-modal');
    createRoomIdInput = document.getElementById('create-room-id-input');
    createRoomPasswordInput = document.getElementById('create-room-password-input');
    confirmCreateRoomBtn = document.getElementById('confirm-create-room-btn');
    cancelCreateRoomBtn = document.getElementById('cancel-create-room-btn');
    createRoomError = document.getElementById('create-room-error');
    toggleCreatePasswordBtn = document.getElementById('toggle-create-password');

    passwordModal = document.getElementById('password-modal');
    joinRoomPasswordInput = document.getElementById('join-room-password-input');
    submitPasswordBtn = document.getElementById('submit-password-btn');
    cancelPasswordBtn = document.getElementById('cancel-password-btn');
    joinPasswordError = document.getElementById('join-password-error');
    toggleJoinPasswordBtn = document.getElementById('toggle-join-password');

    roomNotFoundModal = document.getElementById('room-not-found-modal');
    roomNotFoundHomeBtn = document.getElementById('room-not-found-home-btn');

    // Share password inputs
    sharePasswordArea = document.getElementById('share-password-area');
    sharePasswordInput = document.getElementById('share-password-input');
    copyPasswordBtn = document.getElementById('copy-password-btn');

    // Settings DOM Elements
    settingsBtn = document.getElementById('settings-btn');
    settingsModal = document.getElementById('settings-modal');
    settingsCloseBtn = document.getElementById('settings-close-btn');
    settingsNickname = document.getElementById('settings-nickname');
    settingsBioStatus = document.getElementById('settings-bio-status');
    settingsRemoveFaceBtn = document.getElementById('settings-remove-face-btn');
    settingsRegisterFaceBtn = document.getElementById('settings-register-face-btn');
    settingsScanContainer = document.getElementById('settings-scan-container');
    settingsVideo = document.getElementById('settings-video');
    settingsCanvas = document.getElementById('settings-canvas');
    settingsScanStatus = document.getElementById('settings-scan-status');
    settingsScanDemoBtn = document.getElementById('settings-scan-demo-btn');
    settingsNicknameForm  = document.getElementById('settings-nickname-form');
    settingsNicknameInput = document.getElementById('settings-nickname-input');
    settingsSaveNameBtn   = document.getElementById('settings-save-name-btn');

    // Face ID Modal DOM Elements
    faceScanSection = document.getElementById('face-scan-section');
    profileSetupSection = document.getElementById('profile-setup-section');
    faceVideo = document.getElementById('face-video');
    faceCanvas = document.getElementById('face-canvas');
    faceStatus = document.getElementById('face-status');
    faceDetail = document.getElementById('face-detail');
    faceDemoBtn = document.getElementById('face-demo-btn');
}

// State
let currentRoomID = null;
let myNickname = null;
let myProfilePic = null;
let serverIP = null;
let serverPort = null;
let currentRoomPassword = null;
let amIAdmin = false; // true only for the room creator / current admin

// Persistent user identity — stored in sessionStorage (isolated per browser tab/window)
function getOrCreateUserId() {
    try {
        let uid = sessionStorage.getItem('piktalk_userId');
        if (!uid || uid === 'null' || uid === 'undefined') {
            // Check for persistent face identity from localStorage
            uid = localStorage.getItem('piktalk_face_userid');
        }
        if (!uid || uid === 'null' || uid === 'undefined') {
            uid = 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
            sessionStorage.setItem('piktalk_userId', uid);
        }
        return uid;
    } catch(e) {
        // Fallback if storage is blocked
        return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }
}
let myUserId = getOrCreateUserId();
let _reScanOriginUserId = null;

// Load this tab's saved profile directly from sessionStorage (no server needed).
// This is isolated per tab: opening a new tab to test will start with a fresh, empty profile.
// Returns localStorage key for this face's profile
function _profileKey() {
    const faceId = localStorage.getItem('piktalk_face_userid');
    return faceId ? `piktalk_profile_${faceId}` : 'piktalk_profile_guest';
}

function loadSavedProfile() {
    try {
        const raw = localStorage.getItem(_profileKey());
        if (!raw) return;
        const profile = JSON.parse(raw);
        if (!profile) return;
        // Restore profile picture preview
        if (profile.profilePic) {
            myProfilePic = profile.profilePic;
            if (avatarPreviewImg) {
                avatarPreviewImg.src = profile.profilePic;
                avatarPreviewImg.classList.remove('hidden');
                avatarPreviewImg.style.objectFit = 'cover';
            }
            if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
        }
        // NOTE: do NOT pre-fill nickname here — it is set only after face scan
        // identifies who this person is (in handleScanSuccess)
    } catch(e) {
        console.warn('Could not load saved profile from localStorage:', e);
    }
}

// Save this user's profile locally — keyed to their Face ID
function saveProfileLocally(nickname, profilePic) {
    try {
        _safeLocalSet('piktalk_face_nickname', nickname);
        _safeLocalSet(_profileKey(), JSON.stringify({ nickname, profilePic: profilePic || null }));

        const faceUserId = localStorage.getItem('piktalk_face_userid');
        if (faceUserId) {
            let descriptor = null;
            const descRaw = localStorage.getItem('piktalk_face_descriptor');
            if (descRaw) {
                try { descriptor = new Float32Array(JSON.parse(descRaw)); } catch(e) {}
            }
            if (!descriptor) {
                descriptor = loadFaceDescriptor(); // try loading from users list
            }

            // Update local users database list (and merge any duplicate profiles of this face)
            saveUserInDatabase(faceUserId, descriptor, nickname, profilePic);

            // Sync full multi-pose gallery to server for cross-device match
            const savedUser = getRegisteredUsers().find(u => u.faceUserId === faceUserId);
            const gallery = savedUser && Array.isArray(savedUser.descriptors) ? savedUser.descriptors : null;
            if (descriptor || (gallery && gallery.length > 0)) {
                _syncFaceToServer(faceUserId, descriptor || gallery[0], nickname, profilePic, gallery);
            }
        }
    } catch(e) {
        console.warn('Could not save profile to localStorage:', e);
    }
}

// Voice recording state
let mediaRecorder = null;
let audioChunks = [];
let recordingTimerInterval = null;
let recordingSeconds = 0;
let recordedAudioBlob = null;
let _precomputedAudioDataUrl = null; // pre-built base64 ready for instant send
let previewAudio = null;
let previewPlaying = false;

// Typing indicator state
let typingTimeout = null;
let isCurrentlyTyping = false;

const EMOJI_CATEGORIES = {
    "Smileys": ['😀', '😃', '😄', '😁', '😆', '😅', '😂', '🤣', '😊', '😇', '🙂', '🙃', '😉', '😌', '😍', '🥰', '😘', '😗', '😙', '😚', '😋', '😛', '😝', '😜', '🤪', '🤨', '🧐', '🤓', '😎', '🤩', '🥳', '😏', '😒', '😞', '😔', '😟', '😕', '🙁', '☹️', '😣', '😖', '😫', '😩', '🥺', '😢', '😭', '😤', '😠', '😡', '🤬', '🤯', '😳', '🥵', '🥶', '😱', '😨', '😰', '😥', '😓', '🤗', '🤔', '🤭', '🤫', '🤥', '😶', '😐', '😑', '😬', '🙄', '😯', '😦', '😧', '😮', '😲', '🥱', '😴', '🤤', '😪', '😵', '🤐', '🥴', '🤢', '🤮', '🤧', '😷', '🤒', '🤕', '🤑', '🤠', '😈', '👿', '👹', '👺', '🤡', '💩', '👻', '💀', '☠️', '👽', '👾', '🤖', '🎃'],
    "Love": ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤎', '💔', '❣️', '💕', '💞', '💓', '💗', '💖', '💘', '💝', '💟', '💋', '💌', '❤️‍🔥', '❤️‍🩹'],
    "Reactions": ['🔥', '✨', '⚡️', '💥', '💯', '👏', '🙌', '🎉', '🌟', '🚀', '👀', '💡', '🤔', '🤫', '🤣', '😂', '😅', '💩', '👍', '👎', '🥳', '😡', '😱', '🤡', '☠️', '💀', '👽', '👾'],
    "Fun": ['🎉', '🥳', '🎈', '🎊', '🎁', '🎂', '🎄', '🎆', '🎇', '🎑', '🎐', '🏮', '🎪', '🎨', '🎬', '🎤', '🎧', '🎼', '🎹', '🥁', '🎸', '🎺', '🎻', '🎮', '🕹️', '🎰', '🎲', '🧩', '🧸'],
    "Gestures": ['👍', '👎', '👌', '🤌', '🤙', '🤞', '✌️', '🤟', '🤘', '👈', '👉', '👆', '👇', '🖕', '✊', '👊', '🤛', '🤜', '👏', '🙌', '👐', '🤲', '🤝', '🙏', '👋', '🤚', '🖐️', '✋', '🖖']
};

// Initialization
window.addEventListener('DOMContentLoaded', () => {
    initDOMElements();
    
    const path = window.location.pathname;
    if (path.startsWith('/chat/')) {
        currentRoomID = path.split('/chat/')[1];

        // ── Show connecting overlay instantly – don't wait for socket ──
        showConnectingOverlay(currentRoomID);

        const checkDirectRoom = () => {
            if (socket) {
                socket.emit('check-room', { roomID: currentRoomID });
            }
        };
        if (socket) {
            if (socket.connected) {
                checkDirectRoom();
            } else {
                socket.once('connect', checkDirectRoom);
                // Fallback: if socket takes > 6s, retry once
                setTimeout(() => {
                    if (socket && !socket.connected) {
                        socket.connect();
                    }
                }, 6000);
            }
        }
    } else {
        showHome();
    }

    // Load theme: use saved theme if set, otherwise detect OS system default mode
    const savedTheme = localStorage.getItem('theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    applyTheme(savedTheme);

    // Listen for OS system theme changes if user hasn't manually overridden it
    if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
            if (!localStorage.getItem('theme')) {
                applyTheme(e.matches ? 'dark' : 'light');
            }
        });
    }

    setupEventListeners();
    initLightbox();
    initCropModal();
    initMembersModal();
    initViewportHandler();
    initModalKeyboardHandler();
});

// ── Visual Viewport Handler ──
// Fixes the iOS/Android mobile keyboard issue:
// When keyboard opens, resize the app to the visible area so:
// - No white gap appears below the input bar
// ── Visual Viewport Modal Alignment Helper ──
// Positions active modals absolute relative to the visual viewport to prevent 
// them from getting pushed/scrolled out of view by the mobile keyboard.
function updateActiveModalViewport() {
    if (window.visualViewport) {
        const vv = window.visualViewport;
        const activeModal = document.querySelector('.modal.active');
        if (activeModal && activeModal.classList.contains('keyboard-active')) {
            activeModal.style.setProperty('position', 'absolute', 'important');
            activeModal.style.setProperty('top', `${vv.offsetTop}px`, 'important');
            activeModal.style.setProperty('left', `${vv.offsetLeft}px`, 'important');
            activeModal.style.setProperty('width', `${vv.width}px`, 'important');
            activeModal.style.setProperty('height', `${vv.height}px`, 'important');
        } else if (activeModal) {
            activeModal.style.removeProperty('position');
            activeModal.style.removeProperty('top');
            activeModal.style.removeProperty('left');
            activeModal.style.removeProperty('width');
            activeModal.style.removeProperty('height');
        }
    }
}

// Global scroll helper to scroll and focus latest messages smoothly and accurately
function scrollToBottom(smooth = false) {
    if (!messagesContainer) return;
    const target = messagesContainer.scrollHeight - messagesContainer.clientHeight;
    if (target <= 0) {
        messagesContainer.scrollTop = 0;
        return;
    }
    if (smooth && typeof messagesContainer.scrollTo === 'function') {
        messagesContainer.scrollTo({
            top: target + 100,
            behavior: 'smooth'
        });
    } else {
        messagesContainer.scrollTop = target + 100;
    }
    requestAnimationFrame(() => {
        if (messagesContainer) {
            messagesContainer.scrollTop = messagesContainer.scrollHeight;
        }
    });
}

function focusNewMessage(msgEl, isSentByMe = false) {
    if (!messagesContainer) return;

    // Immediate scroll
    scrollToBottom(false);

    // If message element is provided, monitor dynamic content expansion (images, audio waveform, polls)
    if (msgEl && typeof ResizeObserver !== 'undefined') {
        let resizePasses = 0;
        const ro = new ResizeObserver(() => {
            scrollToBottom(false);
            resizePasses++;
            if (resizePasses >= 8) ro.disconnect();
        });
        ro.observe(msgEl);
        setTimeout(() => ro.disconnect(), 2500);
    }

    // Follow-up frames to guarantee newest message is fully locked in view above input bar
    requestAnimationFrame(() => {
        scrollToBottom(false);
    });
    setTimeout(() => {
        scrollToBottom(true);
    }, 40);
    setTimeout(() => {
        scrollToBottom(false);
    }, 120);
    setTimeout(() => {
        scrollToBottom(false);
    }, 280);
}

// Mobile keyboard handler for iOS/Android:
// - CSS baseline: #chat-view has height:100dvh (correct when no keyboard)
// - When keyboard opens: JS sets chatView.style.height = visualViewport.height
// - When keyboard closes: JS clears inline height so CSS 100dvh takes over
// We ONLY listen to visualViewport resize while the input is focused to avoid
// false positives from browser chrome (URL bar) showing/hiding.
function initViewportHandler() {
    const chatView = document.getElementById('chat-view');
    let vpResizeHandler = null;
    let vpScrollRaf = null;

    function applyKeyboardHeight() {
        if (!window.visualViewport || !chatView) return;
        const vv = window.visualViewport;
        const vh = Math.round(vv.height);
        const vt = Math.max(0, Math.round(vv.offsetTop));

        // Keep layout page scroll locked at 0
        if (window.scrollY !== 0) window.scrollTo(0, 0);
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;

        // Track both height AND offsetTop so iOS Safari keyboard scroll never pushes the chat header off-screen
        document.documentElement.style.setProperty('--viewport-height', vh + 'px');
        document.documentElement.style.setProperty('--viewport-top', vt + 'px');
        chatView.style.setProperty('height', vh + 'px', 'important');
        chatView.style.setProperty('top', vt + 'px', 'important');
        chatView.style.setProperty('left', '0px', 'important');

        scrollToBottom(false);
        updateActiveModalViewport();
    }

    function clearKeyboardHeight() {
        document.documentElement.style.removeProperty('--viewport-height');
        document.documentElement.style.removeProperty('--viewport-top');
        if (!chatView) return;
        // Remove inline styles — CSS 100dvh takes back over
        chatView.style.removeProperty('height');
        chatView.style.removeProperty('top');
        chatView.style.removeProperty('left');
        // Scroll to bottom after keyboard dismisses too
        setTimeout(() => scrollToBottom(false), 60);
        setTimeout(() => scrollToBottom(false), 200);
    }

    // Prevent iOS page scroll (it creates white gaps)
    window.addEventListener('scroll', () => {
        if (window.scrollY !== 0) window.scrollTo(0, 0);
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
        if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
    }, { passive: true });

    if (window.visualViewport) {
        window.visualViewport.addEventListener('scroll', () => {
            if (window.scrollY !== 0 || document.body.scrollTop !== 0 || document.documentElement.scrollTop !== 0) {
                window.scrollTo(0, 0);
                document.body.scrollTop = 0;
                document.documentElement.scrollTop = 0;
            }
            if (document.body.classList.contains('keyboard-active')) {
                if (vpScrollRaf) cancelAnimationFrame(vpScrollRaf);
                vpScrollRaf = requestAnimationFrame(applyKeyboardHeight);
            }
            updateActiveModalViewport();
        }, { passive: true });
    }

    if (messageInput) {
        messageInput.addEventListener('focus', () => {
            _isMessageInputFocused = true;
            document.body.classList.add('keyboard-active');
            // Start listening to visualViewport resize ONLY while keyboard is open
            if (window.visualViewport && !vpResizeHandler) {
                vpResizeHandler = applyKeyboardHeight;
                window.visualViewport.addEventListener('resize', vpResizeHandler);
            }
            // Immediate + staggered calls to catch Safari's slow keyboard animation (300-500ms)
            applyKeyboardHeight();
            setTimeout(applyKeyboardHeight, 60);
            setTimeout(applyKeyboardHeight, 180);
            setTimeout(applyKeyboardHeight, 350);
            setTimeout(applyKeyboardHeight, 550);
        });

        messageInput.addEventListener('blur', () => {
            _isMessageInputFocused = false;
            document.body.classList.remove('keyboard-active');
            // Stop listening to viewport resize — prevent false positives
            if (window.visualViewport && vpResizeHandler) {
                window.visualViewport.removeEventListener('resize', vpResizeHandler);
                vpResizeHandler = null;
            }
            // Restore CSS 100dvh after keyboard dismisses (iOS takes ~400ms)
            setTimeout(clearKeyboardHeight, 100);
            setTimeout(clearKeyboardHeight, 380);
            setTimeout(clearKeyboardHeight, 600);
        });
    }

    // ── Home View Keyboard Handler ──
    const homeViewEl = document.getElementById('home-view');
    let homeVpResizeHandler = null;

    function applyHomeKeyboardHeight() {
        if (!homeViewEl) return;
        const vh = window.visualViewport ? Math.round(window.visualViewport.height) : window.innerHeight;
        document.documentElement.style.setProperty('--viewport-height', vh + 'px');
        homeViewEl.style.setProperty('height', vh + 'px', 'important');
        if (joinRoomInput) {
            joinRoomInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    function clearHomeKeyboardHeight() {
        document.documentElement.style.removeProperty('--viewport-height');
        if (homeViewEl) {
            homeViewEl.style.removeProperty('height');
        }
    }

    if (joinRoomInput) {
        joinRoomInput.addEventListener('focus', () => {
            document.body.classList.add('home-keyboard-active');
            if (window.visualViewport && !homeVpResizeHandler) {
                homeVpResizeHandler = applyHomeKeyboardHeight;
                window.visualViewport.addEventListener('resize', homeVpResizeHandler);
            }
            applyHomeKeyboardHeight();
            setTimeout(applyHomeKeyboardHeight, 60);
            setTimeout(applyHomeKeyboardHeight, 180);
            setTimeout(applyHomeKeyboardHeight, 350);
            setTimeout(applyHomeKeyboardHeight, 550);
        });

        joinRoomInput.addEventListener('blur', () => {
            document.body.classList.remove('home-keyboard-active');
            if (window.visualViewport && homeVpResizeHandler) {
                window.visualViewport.removeEventListener('resize', homeVpResizeHandler);
                homeVpResizeHandler = null;
            }
            setTimeout(clearHomeKeyboardHeight, 100);
            setTimeout(clearHomeKeyboardHeight, 320);
        });
    }
}


// ── Modal Keyboard Handler ──
// Uses focusin/focusout delegation so dynamically created inputs (e.g. poll options)
// also stay cleanly inside the iOS/Android visual viewport when the keyboard opens.
function initModalKeyboardHandler() {
    const modals = document.querySelectorAll('.modal');
    let modalVpHandler = null;

    modals.forEach(modal => {
        let blurTimeout = null;

        modal.addEventListener('focusin', (e) => {
            const tag = e.target && e.target.tagName;
            if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return;
            if (blurTimeout) {
                clearTimeout(blurTimeout);
                blurTimeout = null;
            }
            modal.classList.add('keyboard-active');
            updateActiveModalViewport();
            setTimeout(updateActiveModalViewport, 120);
            setTimeout(updateActiveModalViewport, 350);
            if (window.visualViewport && !modalVpHandler) {
                modalVpHandler = updateActiveModalViewport;
                window.visualViewport.addEventListener('resize', modalVpHandler);
            }
        });

        modal.addEventListener('focusout', () => {
            blurTimeout = setTimeout(() => {
                const active = document.activeElement;
                if (active && modal.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
                    return;
                }
                modal.classList.remove('keyboard-active');
                updateActiveModalViewport();
                if (window.visualViewport && modalVpHandler) {
                    window.visualViewport.removeEventListener('resize', modalVpHandler);
                    modalVpHandler = null;
                }
            }, 120);
        });
    });
}

// ── Manage Focusable Inputs State ──
// Dynamically enables/disables inputs depending on the active view.
// This ensures iOS Safari's Form Assistant knows there is only exactly ONE focusable
// input on the page at any time, which hides/disables the navigation arrows (^ v) and Done bar.
function updateInputsState() {
    const isHomeActive = homeView && homeView.classList.contains('active');
    const isChatActive = chatView && chatView.classList.contains('active');
    const isModalActive = nicknameModal && nicknameModal.classList.contains('active');
    const isCreateRoomModalActive = createRoomModal && createRoomModal.classList.contains('active');
    const isPasswordModalActive = passwordModal && passwordModal.classList.contains('active');
    const isRoomNotFoundModalActive = roomNotFoundModal && roomNotFoundModal.classList.contains('active');
    const anyModalActive = isModalActive || isCreateRoomModalActive || isPasswordModalActive || isRoomNotFoundModalActive;

    // Home view input
    if (joinRoomInput) {
        joinRoomInput.disabled = !isHomeActive || anyModalActive;
        joinRoomInput.setAttribute('tabindex', (isHomeActive && !anyModalActive) ? '0' : '-1');
    }

    // Modal input
    if (nicknameInput) {
        nicknameInput.disabled = !isModalActive;
        nicknameInput.setAttribute('tabindex', isModalActive ? '0' : '-1');
    }

    // Chat input
    if (messageInput) {
        messageInput.disabled = !isChatActive;
        messageInput.setAttribute('tabindex', isChatActive ? '0' : '-1');
    }

    // Custom Room setup inputs
    if (createRoomIdInput) {
        createRoomIdInput.disabled = !isCreateRoomModalActive;
        createRoomIdInput.setAttribute('tabindex', isCreateRoomModalActive ? '0' : '-1');
    }
    if (createRoomPasswordInput) {
        createRoomPasswordInput.disabled = !isCreateRoomModalActive;
        createRoomPasswordInput.setAttribute('tabindex', isCreateRoomModalActive ? '0' : '-1');
    }

    // Password verification input
    if (joinRoomPasswordInput) {
        joinRoomPasswordInput.disabled = !isPasswordModalActive;
        joinRoomPasswordInput.setAttribute('tabindex', isPasswordModalActive ? '0' : '-1');
    }

    // Room link input (always disabled, copy uses modern clipboard API)
    if (roomLinkInput) {
        roomLinkInput.disabled = true;
        roomLinkInput.setAttribute('tabindex', '-1');
    }

    // Hidden file inputs should also be disabled when their views are inactive to satisfy iOS Safari
    if (profilePicInput) {
        profilePicInput.disabled = !isModalActive;
    }
    if (imgInput) {
        imgInput.disabled = !isChatActive;
    }
    [attachDocInput, attachCameraInput, attachGalleryInput, attachAudioInput].forEach(inp => {
        if (inp) inp.disabled = !isChatActive;
    });
}

// ── Manage Theme Color & Elastic Scroll Background ──
// Dynamically adjusts meta theme-color and body background classes.
// This forces iOS Safari to dynamically color its virtual keyboard accessory bar:
// - BLACK/DARK (#000000) when any modal (e.g. Set Your Profile, Crop Avatar) is open,
//   so the keyboard toolbar seamlessly matches the dark overlay background.
// - WHITE (#ffffff) when in Light Mode chat, matching the clean white inputs and messages.
// - INDIGO/NAVY (#0f172a) when in Dark Mode chat, matching the deep dark interface.
function updateThemeColor() {
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    const isLightMode = document.body.classList.contains('light-mode') || document.documentElement.classList.contains('light-mode-active');
    
    // Check if any modal is currently visible
    const isNicknameActive = nicknameModal && nicknameModal.classList.contains('active');
    const isCreateRoomActive = createRoomModal && createRoomModal.classList.contains('active');
    const isPasswordActive = passwordModal && passwordModal.classList.contains('active');
    const isNotFoundActive = roomNotFoundModal && roomNotFoundModal.classList.contains('active');
    const cropModal = document.getElementById('crop-modal');
    const isCropActive = cropModal && cropModal.classList.contains('open');
    const membersModal = document.getElementById('members-modal');
    const isMembersActive = membersModal && membersModal.classList.contains('open');
    
    const isAnyModalActive = isNicknameActive || isCreateRoomActive || isPasswordActive || isNotFoundActive || isCropActive || isMembersActive;

    if (isAnyModalActive) {
        document.documentElement.classList.add('modal-open');
        document.body.classList.add('modal-open');
        if (metaThemeColor) metaThemeColor.setAttribute('content', isLightMode ? '#ffffff' : '#000000');
    } else {
        document.documentElement.classList.remove('modal-open');
        document.body.classList.remove('modal-open');
        if (metaThemeColor) {
            metaThemeColor.setAttribute('content', isLightMode ? '#ffffff' : '#0f172a');
        }
    }
    updateActiveModalViewport();
}

// ═══════════════════════════════════════════════════════════════
// PHOTO & PDF DOWNLOAD UTILITIES
// ═══════════════════════════════════════════════════════════════

function showDownloadToast(text, iconClass) {
    let toast = document.getElementById('piktalk-download-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'piktalk-download-toast';
        toast.className = 'download-toast';
        document.body.appendChild(toast);
    }
    toast.innerHTML = `<i class="${iconClass || 'fas fa-check-circle'}"></i> <span>${escapeHtml(text)}</span>`;
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
        toast.classList.remove('show');
    }, 2800);
}

function getFormattedTimestamp() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function downloadPhotoFile(imgSrc, customFilename) {
    const filename = customFilename || `PikTalk_Photo_${getFormattedTimestamp()}.jpg`;

    if (imgSrc.startsWith('data:image/')) {
        try {
            const parts = imgSrc.split(',');
            const mimeMatch = parts[0].match(/:(.*?);/);
            const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
            const bin = atob(parts[1]);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const blob = new Blob([arr], { type: mime });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 30000);
            showDownloadToast('Photo downloaded successfully!', 'fas fa-image');
            return;
        } catch (e) {}
        const a = document.createElement('a');
        a.href = imgSrc;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showDownloadToast('Photo downloaded successfully!', 'fas fa-image');
        return;
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || img.width;
            canvas.height = img.naturalHeight || img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            canvas.toBlob((blob) => {
                if (!blob) {
                    _fallbackFileDownload(imgSrc, filename);
                    return;
                }
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 30000);
                showDownloadToast('Photo downloaded successfully!', 'fas fa-image');
            }, 'image/jpeg', 0.95);
        } catch (e) {
            _fallbackFileDownload(imgSrc, filename);
        }
    };
    img.onerror = () => _fallbackFileDownload(imgSrc, filename);
    img.src = imgSrc;
}

function _fallbackFileDownload(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.target = '_blank';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showDownloadToast('Photo downloaded!', 'fas fa-image');
}

async function downloadPhotoAsPDF(imgSrc, customFilename) {
    const filename = customFilename || `PikTalk_Photo_${getFormattedTimestamp()}.pdf`;
    showDownloadToast('Generating PDF...', 'fas fa-spinner fa-spin');

    const loadImage = (src) => new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = (e) => reject(e);
        img.src = src;
    });

    try {
        const img = await loadImage(imgSrc);
        const w = img.naturalWidth || img.width || 800;
        const h = img.naturalHeight || img.height || 600;

        // 1. Try window.jspdf if loaded via CDN
        if (window.jspdf && window.jspdf.jsPDF) {
            const ptW = Math.round(w * 0.75);
            const ptH = Math.round(h * 0.75);
            const orientation = w >= h ? 'landscape' : 'portrait';
            const doc = new window.jspdf.jsPDF({
                orientation: orientation,
                unit: 'pt',
                format: [ptW, ptH]
            });

            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            const jpegData = canvas.toDataURL('image/jpeg', 0.95);
            doc.addImage(jpegData, 'JPEG', 0, 0, ptW, ptH, undefined, 'FAST');
            doc.save(filename);
            showDownloadToast('PDF downloaded successfully!', 'fas fa-file-pdf');
            return;
        }

        // 2. High-performance pure-JS fallback PDF generator (zero dependency)
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.95);
        const base64Data = dataUrl.split(',')[1];
        const binaryStr = atob(base64Data);
        const jpgBytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
            jpgBytes[i] = binaryStr.charCodeAt(i);
        }

        const pdfBlob = generatePureImagePDF(jpgBytes, w, h);
        const blobUrl = URL.createObjectURL(pdfBlob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
        showDownloadToast('PDF downloaded successfully!', 'fas fa-file-pdf');
    } catch (err) {
        console.error('PDF generation error:', err);
        showDownloadToast('Could not generate PDF', 'fas fa-circle-exclamation');
    }
}

function generatePureImagePDF(jpgBytes, width, height) {
    const ptWidth = Math.round(width * 72 / 96);
    const ptHeight = Math.round(height * 72 / 96);
    const streamContent = `q\n${ptWidth} 0 0 ${ptHeight} 0 0 cm\n/Im0 Do\nQ\n`;

    const enc = new TextEncoder();
    const parts = [];
    const offsets = [];

    parts.push(enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));

    offsets[1] = parts.reduce((a, b) => a + b.length, 0);
    parts.push(enc.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));

    offsets[2] = parts.reduce((a, b) => a + b.length, 0);
    parts.push(enc.encode('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));

    offsets[3] = parts.reduce((a, b) => a + b.length, 0);
    parts.push(enc.encode(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptWidth} ${ptHeight}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`));

    offsets[4] = parts.reduce((a, b) => a + b.length, 0);
    const imgHeader = `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpgBytes.length} >>\nstream\n`;
    parts.push(enc.encode(imgHeader));
    parts.push(jpgBytes);
    parts.push(enc.encode('\nendstream\nendobj\n'));

    offsets[5] = parts.reduce((a, b) => a + b.length, 0);
    parts.push(enc.encode(`5 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}endstream\nendobj\n`));

    const startXref = parts.reduce((a, b) => a + b.length, 0);
    let xref = 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) {
        xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF`;
    parts.push(enc.encode(xref));

    return new Blob(parts, { type: 'application/pdf' });
}

function openPhotoDownloadMenu(triggerBtn, imgSrc) {
    closePhotoDownloadMenu();

    const menu = document.createElement('div');
    menu.id = 'active-photo-dl-menu';
    menu.className = 'photo-dl-dropdown visible';
    menu.innerHTML = `
        <div class="photo-dl-header">
            <i class="fas fa-cloud-arrow-down"></i>
            <span>Download Options</span>
        </div>
        <button class="photo-dl-option" data-type="photo">
            <span class="photo-dl-icon photo-icon"><i class="fas fa-image"></i></span>
            <div class="photo-dl-meta">
                <span class="photo-dl-title">Download Photo</span>
                <span class="photo-dl-desc">Save as JPG image</span>
            </div>
            <i class="fas fa-arrow-down photo-dl-action-icon"></i>
        </button>
        <button class="photo-dl-option" data-type="pdf">
            <span class="photo-dl-icon pdf-icon"><i class="fas fa-file-pdf"></i></span>
            <div class="photo-dl-meta">
                <span class="photo-dl-title">Download PDF</span>
                <span class="photo-dl-desc">Save as PDF document</span>
            </div>
            <i class="fas fa-arrow-down photo-dl-action-icon"></i>
        </button>
    `;

    document.body.appendChild(menu);

    menu.querySelector('[data-type="photo"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closePhotoDownloadMenu();
        downloadPhotoFile(imgSrc);
    });

    menu.querySelector('[data-type="pdf"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closePhotoDownloadMenu();
        downloadPhotoAsPDF(imgSrc);
    });

    const rect = triggerBtn.getBoundingClientRect();
    const chatHeader = document.querySelector('.chat-header');
    const headerBottom = chatHeader ? chatHeader.getBoundingClientRect().bottom : 70;
    const safeTop = Math.max(headerBottom + 8, 16);
    const menuWidth = 224;
    const menuHeight = 150;

    let top = rect.top;
    if (top + menuHeight > window.innerHeight - 16) {
        top = window.innerHeight - menuHeight - 16;
    }
    if (top < safeTop) {
        top = safeTop;
    }

    let left;
    if (rect.left > window.innerWidth / 2) {
        left = rect.left - menuWidth - 8;
        if (left < 12) left = rect.right - menuWidth;
    } else {
        left = rect.right + 8;
        if (left + menuWidth > window.innerWidth - 12) {
            left = window.innerWidth - menuWidth - 12;
        }
    }
    if (left < 12) left = 12;

    menu.style.position = 'fixed';
    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
    menu.style.zIndex = '99999';
}

function closePhotoDownloadMenu() {
    const existing = document.getElementById('active-photo-dl-menu');
    if (existing) existing.remove();
}

let currentLightboxSrc = null;

function initLightbox() {
    const lb = document.getElementById('img-lightbox');
    const lbImg = document.getElementById('img-lightbox-img');
    const lbClose = document.getElementById('img-lightbox-close');
    const dlPhotoBtn = document.getElementById('lightbox-dl-photo-btn');
    const dlPdfBtn = document.getElementById('lightbox-dl-pdf-btn');
    if (!lb || !lbImg || !lbClose) return;

    addFastClickListener(lbClose, (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        closeLightbox();
    });
    if (dlPhotoBtn) {
        addFastClickListener(dlPhotoBtn, (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (currentLightboxSrc) downloadPhotoFile(currentLightboxSrc);
        });
    }
    if (dlPdfBtn) {
        addFastClickListener(dlPdfBtn, (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (currentLightboxSrc) downloadPhotoAsPDF(currentLightboxSrc);
        });
    }
    lb.addEventListener('click', (e) => {
        if (e.target === lb || e.target === lbImg) closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeLightbox();
    });
}

function openLightbox(src) {
    const lb = document.getElementById('img-lightbox');
    const lbImg = document.getElementById('img-lightbox-img');
    if (!lb || !lbImg) return;
    currentLightboxSrc = src;
    lbImg.src = src;
    lb.classList.add('open');
    document.body.style.overflow = 'hidden';
}

function closeLightbox() {
    const lb = document.getElementById('img-lightbox');
    if (!lb) return;
    lb.classList.remove('open');
    document.body.style.overflow = '';
}

function renderEmojiPicker() {
    if (!emojiPicker) return;

    // Prevent focus loss when clicking background/scrollbars on desktop
    emojiPicker.addEventListener('mousedown', (e) => {
        if (e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA') {
            e.preventDefault();
        }
    });
    
    emojiPicker.innerHTML = `
        <div class="emoji-tabs">
            <button data-cat="Smileys" class="active" title="Smileys">😀</button>
            <button data-cat="Love" title="Love">❤️</button>
            <button data-cat="Reactions" title="Reactions">🔥</button>
            <button data-cat="Fun" title="Fun">🎉</button>
            <button data-cat="Gestures" title="Gestures">👍</button>
        </div>
        <div id="emoji-list-container" class="emoji-grid"></div>
    `;

    const container = document.getElementById('emoji-list-container');
    const tabs = emojiPicker.querySelectorAll('.emoji-tabs button');
    
    if (!container) {
        console.error("Emoji container not found!");
        return;
    }

    // Track user cursor position & focus state
    let savedCursorPos = null;
    if (messageInput) {
        const updateCursor = () => {
            if (document.activeElement === messageInput) {
                savedCursorPos = messageInput.selectionStart;
                _isMessageInputFocused = true;
            }
        };
        messageInput.addEventListener('focus', () => {
            _isMessageInputFocused = true;
            savedCursorPos = messageInput.selectionStart;
        });
        messageInput.addEventListener('blur', () => {
            try {
                savedCursorPos = messageInput.selectionStart;
            } catch(e) {}
            _isMessageInputFocused = false;
        });
        messageInput.addEventListener('keyup', updateCursor);
        messageInput.addEventListener('mouseup', updateCursor);
        messageInput.addEventListener('touchend', updateCursor);
        messageInput.addEventListener('click', updateCursor);
        messageInput.addEventListener('select', updateCursor);
        messageInput.addEventListener('input', updateCursor);
    }

    function loadCategory(catName) {
        container.innerHTML = '';
        EMOJI_CATEGORIES[catName].forEach(emoji => {
            const span = document.createElement('span');
            span.textContent = emoji;
            
            let _spanTouchHandled = false;
            const insertThisEmoji = (keepKeyboard) => {
                if (!messageInput) return;
                let start = savedCursorPos;
                if (start === null || start === undefined || start < 0) {
                    start = (messageInput.selectionStart != null && keepKeyboard) ? messageInput.selectionStart : messageInput.value.length;
                }
                const end = (messageInput.selectionEnd != null && messageInput.selectionEnd >= start && keepKeyboard) ? messageInput.selectionEnd : start;
                const val = messageInput.value;
                
                messageInput.value = val.slice(0, start) + emoji + val.slice(end);
                const newCursor = start + emoji.length;
                savedCursorPos = newCursor;

                messageInput.dispatchEvent(new Event('input', { bubbles: true }));

                if (keepKeyboard) {
                    messageInput.focus();
                    try {
                        messageInput.setSelectionRange(newCursor, newCursor);
                    } catch(err) {}
                    setTimeout(() => {
                        if (messageInput && !messageInput.disabled) {
                            messageInput.focus();
                            try {
                                messageInput.setSelectionRange(newCursor, newCursor);
                            } catch(err) {}
                        }
                    }, 30);
                }
            };

            span.addEventListener('mousedown', (e) => {
                e.preventDefault();
            });

            span.addEventListener('touchstart', (e) => {
                const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
                if (wasActive) {
                    e.preventDefault();
                    _spanTouchHandled = true;
                    insertThisEmoji(true);
                    setTimeout(() => { _spanTouchHandled = false; }, 350);
                }
            }, { passive: false });

            span.addEventListener('click', (e) => {
                e.stopPropagation();
                if (_spanTouchHandled) return;
                const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
                insertThisEmoji(wasActive);
            });

            container.appendChild(span);
        });
    }

    tabs.forEach(tab => {
        let _tabTouchHandled = false;
        const switchTab = (keepKeyboard) => {
            tabs.forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            loadCategory(tab.dataset.cat);
            if (keepKeyboard) {
                setTimeout(() => {
                    if (messageInput && !messageInput.disabled) messageInput.focus();
                }, 30);
            }
        };

        tab.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        tab.addEventListener('touchstart', (e) => {
            const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
            if (wasActive) {
                e.preventDefault();
                _tabTouchHandled = true;
                switchTab(true);
                setTimeout(() => { _tabTouchHandled = false; }, 350);
            }
        }, { passive: false });

        tab.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_tabTouchHandled) return;
            const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
            switchTab(wasActive);
        });
    });

    // Initial load
    loadCategory("Smileys");
}

function initPasswordToggle(inputEl, btnEl) {
    if (inputEl && btnEl) {
        btnEl.addEventListener('click', (e) => {
            e.preventDefault();
            const type = inputEl.getAttribute('type') === 'password' ? 'text' : 'password';
            inputEl.setAttribute('type', type);
            const icon = btnEl.querySelector('i');
            if (icon) {
                icon.className = type === 'password' ? 'fas fa-eye' : 'fas fa-eye-slash';
            }
        });
    }
}

function setupEventListeners() {
    // Settings toggles
    if (settingsBtn) {
        addFastClickListener(settingsBtn, openSettings);
    }
    if (settingsCloseBtn) {
        addFastClickListener(settingsCloseBtn, closeSettings);
    }
    if (settingsRemoveFaceBtn) {
        addFastClickListener(settingsRemoveFaceBtn, removeFaceCredentials);
    }
    if (settingsRegisterFaceBtn) {
        addFastClickListener(settingsRegisterFaceBtn, startSettingsFaceRegistration);
    }
    if (settingsScanDemoBtn) {
        addFastClickListener(settingsScanDemoBtn, simulateSettingsFaceScan);
    }

    // Settings backdrop click to close settings modal
    if (settingsModal) {
        settingsModal.addEventListener('click', (e) => {
            if (e.target === settingsModal) {
                closeSettings();
            }
        });
    }

    // Face ID Modal buttons
    if (faceDemoBtn) {
        addFastClickListener(faceDemoBtn, simulateFaceScan);
    }

    // Settings nickname save button
    if (settingsSaveNameBtn) {
        addFastClickListener(settingsSaveNameBtn, saveSettingsNickname);
    }

    // Face-not-found retry button
    const faceRetryBtn = document.getElementById('face-retry-btn');
    if (faceRetryBtn) {
        addFastClickListener(faceRetryBtn, () => {
            const wasSettings = faceScanIsSettings;
            const wasReScan = faceScanIsReScan;
            const faceNotFoundEl = document.getElementById('face-not-found');
            if (faceNotFoundEl) {
                faceNotFoundEl.classList.add('hidden');
                const msgEl = faceNotFoundEl.querySelector('.face-not-found-msg');
                if (msgEl) msgEl.innerHTML = 'Face not found.<br>Please look directly at the camera.';
            }
            if (faceScanStatusEl) {
                faceScanStatusEl.className = 'face-status';
                faceScanStatusEl.innerHTML = '<i class="fas fa-camera"></i> Align face in camera frame...';
            }
            if (faceScanDetailEl) faceScanDetailEl.textContent = 'Hold steady for a moment';
            stopFaceScanFlow();
            setTimeout(() => startFaceScanFlow(wasSettings, wasReScan), 120);
        });
    }

    // Settings Face-not-found retry button
    const settingsFaceRetryBtn = document.getElementById('settings-face-retry-btn');
    if (settingsFaceRetryBtn) {
        addFastClickListener(settingsFaceRetryBtn, () => {
            const settingsFaceNotFoundEl = document.getElementById('settings-face-not-found');
            if (settingsFaceNotFoundEl) {
                settingsFaceNotFoundEl.classList.add('hidden');
                const msgEl = settingsFaceNotFoundEl.querySelector('.face-not-found-msg');
                if (msgEl) msgEl.innerHTML = 'Face not found.<br>Please look directly at the camera.';
            }
            if (faceScanStatusEl) {
                faceScanStatusEl.className = 'face-status';
                faceScanStatusEl.innerHTML = '<i class="fas fa-camera"></i> Align face in camera frame...';
            }
            stopFaceScanFlow();
            setTimeout(() => startFaceScanFlow(true, false), 120);
        });
    }

    // Password toggles
    initPasswordToggle(createRoomPasswordInput, toggleCreatePasswordBtn);
    initPasswordToggle(joinRoomPasswordInput, toggleJoinPasswordBtn);

    // Host room creation modal triggers with 0ms fast tap
    if (createRoomBtn) {
        addFastClickListener(createRoomBtn, () => {
            loadFaceModels();
            const randomID = Math.random().toString(36).substring(2, 9);
            if (createRoomIdInput) createRoomIdInput.value = randomID;
            if (createRoomPasswordInput) createRoomPasswordInput.value = '';
            if (createRoomError) createRoomError.style.display = 'none';
            if (createRoomModal) createRoomModal.classList.add('active');
            updateInputsState();
            updateThemeColor();
        });
    }

    if (cancelCreateRoomBtn) {
        addFastClickListener(cancelCreateRoomBtn, () => {
            if (createRoomModal) createRoomModal.classList.remove('active');
            updateInputsState();
            updateThemeColor();
        });
    }

    if (confirmCreateRoomBtn) {
        addFastClickListener(confirmCreateRoomBtn, () => {
            loadFaceModels();
            let roomID = createRoomIdInput.value.trim();
            if (!roomID) {
                roomID = Math.random().toString(36).substring(2, 9);
            }
            if (!/^[a-zA-Z0-9-_]+$/.test(roomID)) {
                if (createRoomError) {
                    createRoomError.textContent = 'Room ID can only contain letters, numbers, hyphens, and underscores.';
                    createRoomError.style.display = 'block';
                }
                return;
            }

            ensureSocketLive();

            currentRoomID = roomID;
            currentRoomPassword = (createRoomPasswordInput && createRoomPasswordInput.value.trim()) || null;
            if (createRoomModal) createRoomModal.classList.remove('active');
            window.history.pushState({}, '', `/chat/${currentRoomID}`);
            showPhoneModal(showNicknameModal);

            if (socket && socket.connected) {
                socket.emit('check-room-id-available', { roomID });
            }
        });
    }

    // Enter Room ID on home screen with fast tap
    if (joinRoomBtn) {
        addFastClickListener(joinRoomBtn, () => {
            loadFaceModels();
            const roomID = joinRoomInput.value.trim();
            if (roomID) {
                ensureSocketLive();
                if (socket && socket.connected) {
                    socket.emit('check-room', { roomID });
                }
                currentRoomID = roomID;
                window.history.pushState({}, '', `/chat/${currentRoomID}`);
                showPhoneModal(showNicknameModal);
            }
        });
    }

    if (joinRoomInput) joinRoomInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            joinRoomBtn.click();
        }
    });

    // Password modal cancel/submit
    if (cancelPasswordBtn) {
        addFastClickListener(cancelPasswordBtn, () => {
            if (passwordModal) passwordModal.classList.remove('active');
            window.location.href = '/';
        });
    }

    if (submitPasswordBtn) {
        addFastClickListener(submitPasswordBtn, () => {
            const password = joinRoomPasswordInput.value.trim();
            ensureSocketLive();
            if (socket && currentRoomID) {
                socket.emit('verify-password', { roomID: currentRoomID, password });
            }
        });
    }

    if (joinRoomPasswordInput) joinRoomPasswordInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            submitPasswordBtn.click();
        }
    });

    // Room not found modal triggers
    if (roomNotFoundHomeBtn) {
        addFastClickListener(roomNotFoundHomeBtn, () => {
            window.location.href = '/';
        });
    }

    if (joinChatBtn) {
        addFastClickListener(joinChatBtn, () => {
            const nick = nicknameInput.value.trim();
            if (nick) {
                myNickname = nick;
                saveProfileLocally(myNickname, myProfilePic);
                // Sync nickname + profilePic to server so cross-device face match returns correct profile
                const faceId = localStorage.getItem('piktalk_face_userid');
                const savedDescRaw = localStorage.getItem('piktalk_face_descriptor');
                if (faceId && savedDescRaw) {
                    try {
                        const desc = JSON.parse(savedDescRaw);
                        _syncFaceToServer(faceId, desc, myNickname, myProfilePic);
                    } catch(e) {}
                }
                showChat();
                if (socket) {
                    socket.emit('join-room', {
                        roomID: currentRoomID,
                        nickname: myNickname,
                        profilePic: myProfilePic,
                        userId: myUserId,
                        password: currentRoomPassword
                    });
                } else {
                    console.warn("Socket not initialized. Attempting fallback join...");
                }
            }
        });
    }

    if (nicknameInput) nicknameInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            joinChatBtn.click();
        }
    });

    if (inviteBtn) {
        addFastClickListener(inviteBtn, () => {
            if (shareSection) {
                shareSection.classList.toggle('hidden');
                if (!shareSection.classList.contains('hidden')) {
                    if (currentRoomPassword && amIAdmin) {
                        if (sharePasswordArea) sharePasswordArea.style.display = 'block';
                        if (sharePasswordInput) sharePasswordInput.value = currentRoomPassword;
                    } else {
                        if (sharePasswordArea) sharePasswordArea.style.display = 'none';
                    }
                }
            }
        });
    }

    if (copyBtn) {
        addFastClickListener(copyBtn, () => {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(roomLinkInput.value).then(() => {
                    copyBtn.textContent = 'Copied!';
                    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
                }).catch(() => {
                    fallbackCopy();
                });
            } else {
                fallbackCopy();
            }

            // Internal helper to support clipboard-incompatible environments
            function fallbackCopy() {
                const wasDisabled = roomLinkInput.disabled;
                roomLinkInput.disabled = false;
                roomLinkInput.select();
                document.execCommand('copy');
                roomLinkInput.disabled = wasDisabled;
                copyBtn.textContent = 'Copied!';
                setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
            }
        });
    }

    if (copyPasswordBtn) {
        addFastClickListener(copyPasswordBtn, () => {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(sharePasswordInput.value).then(() => {
                    copyPasswordBtn.textContent = 'Copied!';
                    setTimeout(() => { copyPasswordBtn.textContent = 'Copy'; }, 2000);
                }).catch(() => {
                    fallbackCopyPassword();
                });
            } else {
                fallbackCopyPassword();
            }

            function fallbackCopyPassword() {
                const wasDisabled = sharePasswordInput.disabled;
                sharePasswordInput.disabled = false;
                sharePasswordInput.select();
                document.execCommand('copy');
                sharePasswordInput.disabled = wasDisabled;
                copyPasswordBtn.textContent = 'Copied!';
                setTimeout(() => { copyPasswordBtn.textContent = 'Copy'; }, 2000);
            }
        });
    }

    if (leaveBtn) {
        addFastClickListener(leaveBtn, () => {
            window.location.href = '/';
        });
    }

    if (emojiBtn) {
        let _emojiBtnTouchHandled = false;
        let _emojiRendered = false;
        const toggleEmojiPicker = (keepKeyboard) => {
            if (!_emojiRendered) {
                renderEmojiPicker();
                _emojiRendered = true;
            }
            emojiPicker.classList.toggle('hidden');
            if (keepKeyboard) {
                setTimeout(() => {
                    if (messageInput && !messageInput.disabled) messageInput.focus();
                }, 30);
            }
        };

        emojiBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        emojiBtn.addEventListener('touchstart', (e) => {
            const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
            if (wasActive) {
                e.preventDefault();
                _emojiBtnTouchHandled = true;
                toggleEmojiPicker(true);
                setTimeout(() => { _emojiBtnTouchHandled = false; }, 350);
            }
        }, { passive: false });

        emojiBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_emojiBtnTouchHandled) return;
            const wasActive = (document.activeElement === messageInput || _isMessageInputFocused);
            toggleEmojiPicker(wasActive);
        });
    }

    document.addEventListener('click', (e) => {
        if (emojiPicker && !emojiPicker.contains(e.target) && e.target !== emojiBtn) {
            emojiPicker.classList.add('hidden');
        }
    });

    if (themeToggle) addFastClickListener(themeToggle, toggleTheme);
    if (homeThemeToggle) addFastClickListener(homeThemeToggle, toggleTheme);
    
    // ── Scan button: navigate back to biometric face scan ──
    let _lastReScanTap = 0;
    function triggerFaceReScan(e) {
        if (e) {
            if (e.preventDefault) e.preventDefault();
            if (e.stopPropagation) e.stopPropagation();
        }
        const now = Date.now();
        if (now - _lastReScanTap < 500) return; // Debounce rapid double-taps
        _lastReScanTap = now;

        // Dismiss open mobile keyboard immediately before switching back to camera view
        try {
            if (nicknameInput) nicknameInput.blur();
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
                document.activeElement.blur();
            }
        } catch(err) {}
        document.body.classList.remove('keyboard-active');
        if (nicknameModal) nicknameModal.classList.remove('keyboard-active');

        // Remember the user whose profile was active before clicking re-scan
        _reScanOriginUserId = localStorage.getItem('piktalk_face_userid') || myUserId || null;

        // Fully reset previous user's temporary identity so re-scan starts 100% clean
        myProfilePic = null;
        myNickname = '';
        myUserId = '';
        faceCapturedDescriptor = null;
        _descriptorSamples = [];
        _descriptorSampleWeights = [];
        _descriptorExtracting = false;
        localStorage.removeItem('piktalk_face_userid');
        localStorage.removeItem('piktalk_face_nickname');
        sessionStorage.removeItem('piktalk_userId');

        if (nicknameInput) {
            nicknameInput.value = '';
            nicknameInput.placeholder = 'Enter Nickname...';
        }
        if (avatarPreviewImg) {
            avatarPreviewImg.src = '';
            avatarPreviewImg.classList.add('hidden');
        }
        if (avatarPreviewIcon) {
            avatarPreviewIcon.classList.remove('hidden');
        }

        if (profileSetupSection) profileSetupSection.classList.add('hidden');
        if (faceScanSection) faceScanSection.classList.remove('hidden');

        updateInputsState();
        updateThemeColor();
        updateActiveModalViewport();

        // Immediately reset scan circle UI
        if (faceVideo) {
            const scanner = faceVideo.closest('.circular-scanner');
            if (scanner) {
                scanner.className = 'circular-scanner scanning';
                scanner.style.borderColor = '';
            }
        }
        if (faceStatus) {
            faceStatus.className = 'face-status';
            faceStatus.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> <span class="scan-status-text">Scanning (0%)</span>';
        }
        const bar = document.getElementById('scan-progress-bar');
        if (bar) bar.style.width = '0%';
        const faceNotFoundEl = document.getElementById('face-not-found');
        if (faceNotFoundEl) faceNotFoundEl.classList.add('hidden');

        startFaceScanFlow(false, true);
    }
    const avatarScanBtn = document.getElementById('avatar-scan-btn');
    if (avatarScanBtn) {
        addFastClickListener(avatarScanBtn, triggerFaceReScan);
    }
    if (avatarPreviewContainer) {
        addFastClickListener(avatarPreviewContainer, triggerFaceReScan);
    }

    if (profilePicInput) profilePicInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (file.size > 20000000) { alert('Image too large (Max 20MB)'); return; }
        const reader = new FileReader();
        reader.onload = (ev) => openCropModal(ev.target.result);
        reader.readAsDataURL(file);
        profilePicInput.value = '';
    });

    if (sendBtn) {
        // Prevent send button from stealing focus from the textarea on mobile
        sendBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });
        addFastClickListener(sendBtn, () => {
            sendMessage();
        });
    }
    function resizeMessageInput() {
        if (!messageInput) return;
        messageInput.style.height = 'auto';
        const newHeight = Math.min(Math.max(messageInput.scrollHeight, 38), 120);
        messageInput.style.height = newHeight + 'px';
        messageInput.style.overflowY = messageInput.scrollHeight > 120 ? 'auto' : 'hidden';
        // Always scroll to bottom so cursor/latest emoji stays visible
        messageInput.scrollTop = messageInput.scrollHeight;
    }

    let _lastTypingEmitTime = 0;

    function emitMyTyping() {
        if (socket && currentRoomID) {
            const now = Date.now();
            // Emit immediately on first keystroke or every 400ms while user is actively composing
            if (now - _lastTypingEmitTime > 400) {
                _lastTypingEmitTime = now;
                const currentName = myNickname || (localStorage.getItem('piktalk_saved_profile') ? JSON.parse(localStorage.getItem('piktalk_saved_profile')).nickname : '') || 'Someone';
                socket.emit('typing', {
                    roomID: currentRoomID,
                    nickname: currentName,
                    profilePic: myProfilePic || null
                });
            }

            // Reliable 1800ms debounce so the indicator remains visible steadily while composing
            clearTimeout(typingTimeout);
            typingTimeout = setTimeout(() => {
                emitMyStopTyping();
            }, 1800);
        }
    }

    function emitMyStopTyping() {
        clearTimeout(typingTimeout);
        _lastTypingEmitTime = 0;
        if (socket && currentRoomID) {
            socket.emit('stop-typing', { roomID: currentRoomID });
        }
    }

    if (messageInput) {
        messageInput.addEventListener('input', () => {
            resizeMessageInput();
            if (messageInput.value.trim().length > 0) {
                emitMyTyping();
            } else {
                emitMyStopTyping();
            }
        });

        messageInput.addEventListener('keydown', (e) => {
            const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
            if (!isMobile && e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                emitMyStopTyping();
                sendMessage();
            } else {
                emitMyTyping();
            }
        });

        messageInput.addEventListener('blur', () => {
            emitMyStopTyping();
        });

        messageInput.addEventListener('compositionstart', emitMyTyping);
        messageInput.addEventListener('compositionupdate', emitMyTyping);
        messageInput.addEventListener('compositionend', emitMyTyping);
    }

    // Attachment Menu Toggle — guaranteed instant 1-click / 1-tap open
    if (attachBtn && attachMenu) {
        const openMenu = () => {
            attachMenu.classList.remove('hidden');
            attachBtn.classList.add('menu-open');
            if (emojiPicker && !emojiPicker.classList.contains('hidden')) {
                emojiPicker.classList.add('hidden');
                _isMessageInputFocused = false;
            }
        };

        const closeMenu = () => {
            attachMenu.classList.add('hidden');
            attachBtn.classList.remove('menu-open');
        };

        const toggleMenu = () => {
            if (!attachMenu.classList.contains('hidden')) {
                closeMenu();
            } else {
                openMenu();
            }
        };

        // Prevent textarea blur or accidental deselect
        attachBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        // Fast & reliable 1-click/1-tap listener for mobile and desktop
        addFastClickListener(attachBtn, (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            toggleMenu();
        });

        // Close when clicking / tapping outside (delay check slightly on touch so iOS <label> file inputs never cancel)
        const handleOutsideClose = (e) => {
            if (!attachMenu.classList.contains('hidden')) {
                const target = e.target;
                if (target && !attachMenu.contains(target) && !attachBtn.contains(target)) {
                    closeMenu();
                }
            }
        };

        document.addEventListener('click', handleOutsideClose);
    }
    
    // AI smart replies trigger
    if (aiBtn) {
        const renderAISuggestionsBatch = () => {
            if (!aiRepliesList) return;
            aiRepliesList.innerHTML = '';

            const total = currentAISuggestions.length;
            if (total === 0) {
                aiRepliesBar.classList.add('hidden');
                return;
            }

            // If all have been shown, reset the shown set and re-shuffle (start fresh cycle)
            if (shownIndices.size >= total) {
                shownIndices.clear();
                currentAISuggestionsIndex = 0;
                // Re-shuffle so it feels fresh and new
                for (let i = total - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [currentAISuggestions[i], currentAISuggestions[j]] = [currentAISuggestions[j], currentAISuggestions[i]];
                }
            }

            // Collect up to 3 suggestions that haven't been shown yet
            const batch = [];
            let checked = 0;
            let idx = currentAISuggestionsIndex;
            while (batch.length < 3 && checked < total) {
                if (!shownIndices.has(idx)) {
                    batch.push({ idx, reply: currentAISuggestions[idx] });
                }
                idx = (idx + 1) % total;
                checked++;
            }

            // Mark these as shown
            batch.forEach(b => shownIndices.add(b.idx));
            // Next "More" starts from where we left off
            currentAISuggestionsIndex = idx;

            batch.forEach(({ reply }) => {
                const chip = document.createElement('button');
                chip.className = 'ai-reply-chip';
                chip.textContent = reply;

                const handleSelect = (ev) => {
                    if (ev) ev.stopPropagation();
                    if (messageInput) {
                        messageInput.value = reply;
                        messageInput.focus();
                        messageInput.style.height = 'auto';
                        messageInput.style.height = (messageInput.scrollHeight) + 'px';
                    }
                    aiRepliesBar.classList.add('hidden');
                };

                // Prevent keyboard dismissal on click/tap
                chip.addEventListener('mousedown', (ev) => ev.preventDefault());
                chip.addEventListener('click', handleSelect);

                aiRepliesList.appendChild(chip);
            });

            // Always show More button if total > 3 to allow infinite cycling
            if (total > 3) {
                const moreChip = document.createElement('button');
                moreChip.className = 'ai-reply-chip more-btn';
                moreChip.innerHTML = '<i class="fas fa-arrows-rotate" style="margin-right: 4px; font-size: 0.75rem;"></i> More';

                const handleMore = (ev) => {
                    if (ev) ev.stopPropagation();
                    renderAISuggestionsBatch();
                    setTimeout(() => {
                        if (messageInput && !messageInput.disabled) messageInput.focus();
                    }, 50);
                };

                // Prevent keyboard dismissal on click/tap
                moreChip.addEventListener('mousedown', (ev) => ev.preventDefault());
                moreChip.addEventListener('click', handleMore);

                aiRepliesList.appendChild(moreChip);
            }
        };

        refreshAISuggestions = () => {
            currentAISuggestions = generateAISmartReplies();
            // Shuffle so suggestions feel fresh each time
            for (let i = currentAISuggestions.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [currentAISuggestions[i], currentAISuggestions[j]] = [currentAISuggestions[j], currentAISuggestions[i]];
            }
            currentAISuggestionsIndex = 0;
            shownIndices = new Set();
            renderAISuggestionsBatch();
        };

        const toggleAISuggestions = (e) => {
            if (e) e.stopPropagation();
            const isHidden = aiRepliesBar.classList.contains('hidden');
            if (!isHidden) {
                aiRepliesBar.classList.add('hidden');
                return;
            }

            aiRepliesBar.classList.remove('hidden');
            aiRepliesList.innerHTML = `
                <div class="ai-replies-loading">
                    <div class="ai-sparkle-container">
                        <div class="ai-sparkle-dot"></div>
                        <div class="ai-sparkle-dot"></div>
                        <div class="ai-sparkle-dot"></div>
                    </div>
                    Analyzing chat context...
                </div>
            `;

            setTimeout(() => {
                refreshAISuggestions();
            }, 450);
        };

        // Prevent keyboard from closing when tapping the AI suggestions button
        aiBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        let _aiTouchHandled = false;
        let _aiStartX = 0, _aiStartY = 0, _aiMoved = false;
        aiBtn.addEventListener('touchstart', (e) => {
            if (e.touches && e.touches.length === 1) {
                _aiStartX = e.touches[0].clientX;
                _aiStartY = e.touches[0].clientY;
                _aiMoved = false;
            }
        }, { passive: true });
        aiBtn.addEventListener('touchmove', (e) => {
            if (e.touches && e.touches.length === 1) {
                if (Math.abs(e.touches[0].clientX - _aiStartX) > 12 || Math.abs(e.touches[0].clientY - _aiStartY) > 12) {
                    _aiMoved = true;
                }
            }
        }, { passive: true });
        aiBtn.addEventListener('touchend', (e) => {
            if (_aiMoved) return;
            e.preventDefault();
            _aiTouchHandled = true;
            toggleAISuggestions(e);
            setTimeout(() => { _aiTouchHandled = false; }, 380);
        }, { passive: false });

        aiBtn.addEventListener('click', (e) => {
            if (_aiTouchHandled) return;
            toggleAISuggestions(e);
        });
    }

    if (closeAiBtn) {
        closeAiBtn.addEventListener('mousedown', (e) => e.preventDefault());
        closeAiBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            aiRepliesBar.classList.add('hidden');
            setTimeout(() => {
                if (messageInput && !messageInput.disabled) messageInput.focus();
            }, 50);
        });
    }

    // ── Image Editor Preview & Editor Logic ──
    let editorSelectedFile = null;
    let editorRotationAngle = 0;
    let editorPreviewObjectUrl = null;

    const editorModal = document.getElementById('image-editor-modal');
    const editorCloseBtn = document.getElementById('image-editor-close-btn');
    const editorCancelBtn = document.getElementById('image-editor-cancel-btn');
    const editorSendBtn = document.getElementById('image-editor-send-btn');
    const editorRotateBtn = document.getElementById('image-editor-rotate-btn');
    const editorFilterSelect = document.getElementById('image-editor-filter');
    const editorPreviewImg = document.getElementById('image-editor-preview');

    function openImageEditor(file) {
        if (!file) return;
        editorSelectedFile = file;
        editorRotationAngle = 0;
        
        if (!editorModal || !editorPreviewImg) {
            sendDirectImage(file);
            return;
        }
        
        if (editorFilterSelect) editorFilterSelect.value = 'none';
        editorPreviewImg.style.transform = 'rotate(0deg)';
        editorPreviewImg.style.filter = 'none';

        if (editorPreviewObjectUrl) {
            try { URL.revokeObjectURL(editorPreviewObjectUrl); } catch(e) {}
            editorPreviewObjectUrl = null;
        }

        // Use ObjectURL on mobile/iPhone so 48MP photos don't spike RAM during preview
        if (typeof URL !== 'undefined' && URL.createObjectURL) {
            try {
                editorPreviewObjectUrl = URL.createObjectURL(file);
                editorPreviewImg.src = editorPreviewObjectUrl;
                editorModal.style.display = 'flex';
                editorModal.classList.add('open');
                document.body.classList.add('modal-open');
                return;
            } catch(e) {}
        }

        const reader = new FileReader();
        reader.onload = (e) => {
            editorPreviewImg.src = e.target.result;
            editorModal.style.display = 'flex';
            editorModal.classList.add('open');
            document.body.classList.add('modal-open');
        };
        reader.onerror = () => {
            sendDirectImage(file);
        };
        reader.readAsDataURL(file);
    }

    const closeEditor = () => {
        if (editorModal) {
            editorModal.style.display = 'none';
            editorModal.classList.remove('open');
        }
        document.body.classList.remove('modal-open');
        if (editorPreviewImg) editorPreviewImg.src = '';
        if (editorPreviewObjectUrl) {
            try { URL.revokeObjectURL(editorPreviewObjectUrl); } catch(e) {}
            editorPreviewObjectUrl = null;
        }
        editorSelectedFile = null;
        [imgInput, attachGalleryInput, attachCameraInput, attachDocInput, attachAudioInput].forEach(inp => {
            if (inp) { try { inp.value = ''; } catch(e) {} }
        });
    };

    function sendDirectImage(file) {
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            if (socket && currentRoomID) {
                const optMsgId = '_opt_img_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
                const optimisticData = {
                    msgId: optMsgId,
                    id: socket.id,
                    nickname: myNickname || 'Me',
                    message: '',
                    image: e.target.result,
                    profilePic: myProfilePic || null,
                    replyTo: replyingTo || null
                };
                appendMessage(optimisticData, true);
                markOptimisticMsg(optMsgId);
                emitMyStopTyping();

                socket.emit('send-message', {
                    roomID: currentRoomID,
                    nickname: myNickname || 'Anonymous',
                    profilePic: myProfilePic || null,
                    message: '',
                    image: e.target.result,
                    replyTo: replyingTo || null,
                    msgId: optMsgId
                });
                clearReply();
            }
        };
        reader.readAsDataURL(file);
    }

    if (editorCloseBtn) addFastClickListener(editorCloseBtn, closeEditor);
    if (editorCancelBtn) addFastClickListener(editorCancelBtn, closeEditor);

    if (editorRotateBtn && editorPreviewImg) {
        addFastClickListener(editorRotateBtn, () => {
            editorRotationAngle = (editorRotationAngle + 90) % 360;
            editorPreviewImg.style.transform = `rotate(${editorRotationAngle}deg)`;
        });
    }

    if (editorFilterSelect && editorPreviewImg) {
        editorFilterSelect.addEventListener('change', () => {
            const val = editorFilterSelect.value;
            if (val === 'grayscale') editorPreviewImg.style.filter = 'grayscale(100%)';
            else if (val === 'sepia') editorPreviewImg.style.filter = 'sepia(100%)';
            else if (val === 'invert') editorPreviewImg.style.filter = 'invert(100%)';
            else if (val === 'brightness') editorPreviewImg.style.filter = 'brightness(1.3)';
            else editorPreviewImg.style.filter = 'none';
        });
    }

    if (editorSendBtn) {
        addFastClickListener(editorSendBtn, () => {
            if (!editorSelectedFile) return;

            const oldHtml = editorSendBtn.innerHTML;
            editorSendBtn.disabled = true;
            editorSendBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Sending...';

            const sendPayload = (base64Data) => {
                if (socket && currentRoomID) {
                    const optMsgId = '_opt_img_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
                    const optimisticData = {
                        msgId: optMsgId,
                        id: socket.id,
                        nickname: myNickname || 'Me',
                        message: '',
                        image: base64Data,
                        profilePic: myProfilePic || null,
                        replyTo: replyingTo || null
                    };
                    appendMessage(optimisticData, true);
                    markOptimisticMsg(optMsgId);
                    emitMyStopTyping();

                    socket.emit('send-message', {
                        roomID: currentRoomID,
                        nickname: myNickname || 'Anonymous',
                        profilePic: myProfilePic || null,
                        message: '',
                        image: base64Data,
                        replyTo: replyingTo || null,
                        msgId: optMsgId
                    });
                    clearReply();
                    if (aiRepliesBar) aiRepliesBar.classList.add('hidden');
                    setTimeout(() => {
                        if (messageInput && !messageInput.disabled) messageInput.focus();
                    }, 50);
                }
                editorSendBtn.disabled = false;
                editorSendBtn.innerHTML = oldHtml;
                closeEditor();
            };

            const reader = new FileReader();
            reader.onload = (e) => {
                const rawBase64 = e.target.result;
                if (editorSelectedFile.type === 'image/gif' && editorRotationAngle === 0 && (!editorFilterSelect || editorFilterSelect.value === 'none')) {
                    sendPayload(rawBase64);
                    return;
                }

                const img = new Image();
                img.onload = () => {
                    try {
                        const canvas = document.createElement('canvas');
                        const isRotated90or270 = (editorRotationAngle === 90 || editorRotationAngle === 270);
                        const natW = img.naturalWidth || img.width || 800;
                        const natH = img.naturalHeight || img.height || 600;
                        const destW = isRotated90or270 ? natH : natW;
                        const destH = isRotated90or270 ? natW : natH;

                        const maxW = 1600;
                        const maxH = 1600;
                        let width = destW;
                        let height = destH;
                        if (width > maxW || height > maxH) {
                            if (width > height) {
                                height = Math.round((height * maxW) / width);
                                width = maxW;
                            } else {
                                width = Math.round((width * maxH) / height);
                                height = maxH;
                            }
                        }

                        canvas.width = width;
                        canvas.height = height;
                        const ctx = canvas.getContext('2d');

                        if (editorRotationAngle !== 0) {
                            ctx.translate(canvas.width / 2, canvas.height / 2);
                            ctx.rotate((editorRotationAngle * Math.PI) / 180);
                            const drawW = isRotated90or270 ? height : width;
                            const drawH = isRotated90or270 ? width : height;
                            ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
                        } else {
                            ctx.drawImage(img, 0, 0, width, height);
                        }

                        const filterVal = editorFilterSelect ? editorFilterSelect.value : 'none';
                        if (filterVal && filterVal !== 'none' && ctx.filter !== undefined) {
                            ctx.clearRect(0, 0, canvas.width, canvas.height);
                            if (filterVal === 'grayscale') ctx.filter = 'grayscale(100%)';
                            else if (filterVal === 'sepia') ctx.filter = 'sepia(100%)';
                            else if (filterVal === 'invert') ctx.filter = 'invert(100%)';
                            else if (filterVal === 'brightness') ctx.filter = 'brightness(1.3)';
                            
                            if (editorRotationAngle !== 0) {
                                const drawW = isRotated90or270 ? height : width;
                                const drawH = isRotated90or270 ? width : height;
                                ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
                            } else {
                                ctx.drawImage(img, 0, 0, width, height);
                            }
                        }

                        const compressedBase64 = canvas.toDataURL('image/jpeg', 0.85);
                        sendPayload(compressedBase64);
                    } catch (err) {
                        console.warn('Canvas rendering failed, falling back to raw image:', err);
                        sendPayload(rawBase64);
                    }
                };
                img.onerror = () => {
                    sendPayload(rawBase64);
                };
                img.src = rawBase64;
            };
            reader.onerror = () => {
                editorSendBtn.disabled = false;
                editorSendBtn.innerHTML = oldHtml;
                closeEditor();
            };
            reader.readAsDataURL(editorSelectedFile);
        });
    }

    // ── WhatsApp Attachment Menu Actions ──
    const closeAttachMenu = () => {
        if (attachMenu) attachMenu.classList.add('hidden');
        if (attachBtn) attachBtn.classList.remove('menu-open');
    };

    const handleAttachmentFile = (file) => {
        if (!file) return;
        closeAttachMenu();

        const isImage = (file.type && file.type.startsWith('image/')) || 
                        /\.(jpe?g|png|gif|webp|bmp|heic|heif|svg)$/i.test(file.name || '');

        if (isImage) {
            if (file.size > 50000000) { alert('Image too large (Max 50MB)'); return; }
            openImageEditor(file);
        } else {
            if (file.size > 1073741824) { alert('File too large (Max 1GB)'); return; }
            sendFileAttachment(file);
        }
    };

    // Attach File Inputs (Doc, Camera, Gallery, Audio)
    [attachDocInput, attachCameraInput, attachGalleryInput, attachAudioInput].forEach(inputEl => {
        if (inputEl) {
            inputEl.addEventListener('change', () => {
                const file = inputEl.files && inputEl.files[0];
                handleAttachmentFile(file);
                setTimeout(() => { try { inputEl.value = ''; } catch(e) {} }, 300);
            });
        }
    });

    // Attach Location Action
    if (attachLocationBtn) {
        addFastClickListener(attachLocationBtn, () => {
            closeAttachMenu();
            if (!navigator.geolocation) {
                alert('Geolocation is not supported by your browser.');
                return;
            }
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    if (socket && currentRoomID) {
                        socket.emit('send-message', {
                            roomID: currentRoomID,
                            nickname: myNickname || 'Anonymous',
                            profilePic: myProfilePic || null,
                            message: '',
                            location: {
                                lat: pos.coords.latitude,
                                lng: pos.coords.longitude
                            },
                            replyTo: replyingTo || null
                        });
                        clearReply();
                    }
                },
                (err) => {
                    alert('Could not retrieve location: ' + (err.message || 'Permission denied'));
                },
                { enableHighAccuracy: true, timeout: 10000 }
            );
        });
    }

    // Attach Poll Action
    if (attachPollBtn) {
        addFastClickListener(attachPollBtn, () => {
            closeAttachMenu();
            openPollModal();
        });
    }

    // Poll Modal Event Listeners
    if (closePollBtn) {
        addFastClickListener(closePollBtn, closePollModal);
    }
    if (pollAddOptionBtn) {
        addFastClickListener(pollAddOptionBtn, () => addPollOptionRow());
    }
    if (pollSubmitBtn) {
        addFastClickListener(pollSubmitBtn, submitPoll);
    }
    if (pollModal) {
        pollModal.addEventListener('click', (e) => {
            if (e.target === pollModal) closePollModal();
        });
    }

    // ── Multilingual Voice-to-Text Engine Initialization ──
    voiceToTextEngine = new VoiceToTextEngine();
    voiceToTextEngine.init();

    // ── WhatsApp-style Voice Message Initialization ──
    initVoiceMessage();

    // Close any open menus when tapping elsewhere (optimized: defined once globally)
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#active-photo-dl-menu') && !e.target.closest('.photo-action-dl-btn')) {
            closePhotoDownloadMenu();
        }
        document.querySelectorAll('.quick-react-menu.visible').forEach(m => m.classList.remove('visible'));
        document.querySelectorAll('.emoji-bottom-sheet-overlay').forEach(m => m.remove());
        if (window._suppressActionCloseUntil && Date.now() < window._suppressActionCloseUntil) {
            return;
        }
        if (!e.target.closest('.msg-action-bar')) {
            document.querySelectorAll('.message.action-visible').forEach(m => m.classList.remove('action-visible'));
        }
    }, { once: false, capture: true, passive: true });

    if (messagesContainer) {
        messagesContainer.addEventListener('scroll', () => {
            closePhotoDownloadMenu();
        }, { passive: true });
    }
}

// ── Modern Multilingual Voice-to-Text Engine ──

function formatSeconds(s) {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toString().padStart(2, '0')}`;
}

// ══════════════════════════════════════════════════════════════
//  WhatsApp-style Voice Message Feature
// ══════════════════════════════════════════════════════════════

function initVoiceMessage() {
    if (!vmBtn) return;

    // Click to start; click again to stop (shows preview)
    addFastClickListener(vmBtn, () => {
        if (_vmMediaRecorder && _vmMediaRecorder.state === 'recording') {
            _vmStopRecording();
        } else {
            _vmStartRecording();
        }
    });

    if (vmCancelBtn)        addFastClickListener(vmCancelBtn,       _vmCancelRecording);
    if (vmStopBtn)          addFastClickListener(vmStopBtn,         _vmStopRecording);
    if (vmPreviewCancelBtn) addFastClickListener(vmPreviewCancelBtn, _vmDiscardPreview);
    if (vmPreviewPlayBtn)   addFastClickListener(vmPreviewPlayBtn,  _vmTogglePreview);
    if (vmSendBtn)          addFastClickListener(vmSendBtn,         _vmSendVoice);

    // Seek on progress bar
    const progressWrap = document.getElementById('vm-progress-wrap');
    if (progressWrap) {
        progressWrap.addEventListener('click', (e) => {
            if (!_vmPreviewAudio || !_vmPreviewAudio.duration) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            _vmPreviewAudio.currentTime = ratio * _vmPreviewAudio.duration;
        });
    }
}

let _vmSelectedMimeType = '';

async function _vmStartRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        alert('Microphone not supported in this browser.');
        return;
    }
    if (typeof MediaRecorder === 'undefined') {
        alert('Voice recording is not supported in this browser.');
        return;
    }
    try {
        // Avoid forcing sampleRate:16000 — iOS Safari hardware operates at 44.1/48kHz and may reject/distort 16kHz
        _vmStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
    } catch (e) {
        alert('Microphone access denied. Please allow microphone access and try again.');
        return;
    }

    _vmAudioChunks  = [];
    _vmSeconds      = 0;
    _vmRecordedBlob = null;
    _vmSelectedMimeType = '';

    // Pick best cross-platform codec; prefer audio/mp4 on iOS Safari (iOS cannot record/play WebM reliably)
    const isIOS = _isIOSDevice();
    const candidates = isIOS
        ? ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac']
        : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];

    if (typeof MediaRecorder.isTypeSupported === 'function') {
        for (const c of candidates) {
            try {
                if (MediaRecorder.isTypeSupported(c)) {
                    _vmSelectedMimeType = c;
                    break;
                }
            } catch (e) {}
        }
    }

    try {
        const opts = {};
        if (_vmSelectedMimeType) opts.mimeType = _vmSelectedMimeType;
        if (!isIOS) opts.audioBitsPerSecond = 32000;
        _vmMediaRecorder = Object.keys(opts).length ? new MediaRecorder(_vmStream, opts) : new MediaRecorder(_vmStream);
    } catch (e) {
        try {
            _vmMediaRecorder = _vmSelectedMimeType
                ? new MediaRecorder(_vmStream, { mimeType: _vmSelectedMimeType })
                : new MediaRecorder(_vmStream);
        } catch (e2) {
            _vmMediaRecorder = new MediaRecorder(_vmStream);
        }
    }

    _vmMediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) _vmAudioChunks.push(e.data);
    };
    _vmMediaRecorder.onstop = _vmOnRecordingStop;
    // On iOS Safari, calling start() without a short timeslice ensures the MP4 moov/mdat header writes cleanly
    if (isIOS) {
        _vmMediaRecorder.start();
    } else {
        _vmMediaRecorder.start(250);
    }

    // Show recording bar, hide preview bar
    if (vmRecordingBar)  vmRecordingBar.classList.remove('hidden');
    if (vmPreviewBar)    vmPreviewBar.classList.add('hidden');
    if (vmBtn)           vmBtn.classList.add('recording');
    if (vmRecordingTimer) vmRecordingTimer.textContent = '0:00';

    // Notify room (typing indicator style)
    if (socket && currentRoomID) {
        socket.emit('voice-recording-start', { roomID: currentRoomID, nickname: myNickname, profilePic: myProfilePic || null });
    }

    // Timer
    _vmTimerInterval = setInterval(() => {
        _vmSeconds++;
        if (vmRecordingTimer) vmRecordingTimer.textContent = formatSeconds(_vmSeconds);
        // Refresh recording indicator every 3s
        if (_vmSeconds % 3 === 0 && socket && currentRoomID) {
            socket.emit('voice-recording-start', { roomID: currentRoomID, nickname: myNickname, profilePic: myProfilePic || null });
        }
        if (_vmSeconds >= 120) _vmStopRecording(); // max 2 min
    }, 1000);

    // Live waveform visualizer
    _vmStartLiveWaveform(_vmStream);
}

function _vmStartLiveWaveform(stream) {
    try {
        _vmAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (_vmAudioCtx.state === 'suspended') {
            _vmAudioCtx.resume().catch(() => {});
        }
        _vmAnalyser = _vmAudioCtx.createAnalyser();
        _vmAnalyser.fftSize = 32;
        const src = _vmAudioCtx.createMediaStreamSource(stream);
        src.connect(_vmAnalyser);
        const waveformEl = document.getElementById('vm-live-waveform');
        const bars = waveformEl ? Array.from(waveformEl.querySelectorAll('span')) : [];
        const data = new Uint8Array(_vmAnalyser.frequencyBinCount);
        const draw = () => {
            if (!_vmMediaRecorder || _vmMediaRecorder.state !== 'recording') return;
            _vmAnimFrame = requestAnimationFrame(draw);
            _vmAnalyser.getByteFrequencyData(data);
            bars.forEach((bar, i) => {
                const val = data[i % data.length] || 0;
                bar.style.height = Math.max(4, (val / 255) * 24) + 'px';
            });
        };
        draw();
    } catch (e) { /* visualizer is non-critical */ }
}

function _vmStopRecording() {
    if (!_vmMediaRecorder || _vmMediaRecorder.state === 'inactive') return;
    clearInterval(_vmTimerInterval);
    if (_vmAnimFrame) { cancelAnimationFrame(_vmAnimFrame); _vmAnimFrame = null; }
    _vmMediaRecorder.stop();   // triggers onstop → _vmOnRecordingStop
    if (vmBtn) vmBtn.classList.remove('recording');
    if (socket && currentRoomID) {
        socket.emit('voice-recording-stop', { roomID: currentRoomID });
    }
}

function _vmOnRecordingStop() {
    // Release mic
    if (_vmStream)   { _vmStream.getTracks().forEach(t => t.stop()); _vmStream = null; }
    if (_vmAudioCtx) { try { _vmAudioCtx.close(); } catch (e) {} _vmAudioCtx = null; }

    if (_vmAudioChunks.length === 0) { _vmReset(); return; }

    const chunkType = (_vmAudioChunks[0] && _vmAudioChunks[0].type) ? _vmAudioChunks[0].type : '';
    const recordedMime = (_vmMediaRecorder && _vmMediaRecorder.mimeType)
        || _vmSelectedMimeType
        || chunkType
        || (_isIOSDevice() ? 'audio/mp4' : 'audio/webm');
    _vmRecordedBlob = new Blob(_vmAudioChunks, { type: recordedMime });

    if (!_vmRecordedBlob || _vmRecordedBlob.size < 300) { _vmReset(); return; }

    // Hide recording bar, show preview bar
    if (vmRecordingBar) vmRecordingBar.classList.add('hidden');
    if (vmPreviewBar)   vmPreviewBar.classList.remove('hidden');

    // Load audio for preview
    const url = URL.createObjectURL(_vmRecordedBlob);
    _vmPreviewAudio = new Audio();
    _vmPreviewAudio.preload = 'auto';
    _vmPreviewAudio.setAttribute('playsinline', 'true');
    _vmPreviewAudio.src = url;
    try { _vmPreviewAudio.load(); } catch (e) {}

    _vmPreviewAudio.ontimeupdate = () => {
        if (_vmPreviewAudio && _vmPreviewAudio.duration && isFinite(_vmPreviewAudio.duration)) {
            const pct = (_vmPreviewAudio.currentTime / _vmPreviewAudio.duration) * 100;
            if (vmProgressBar) vmProgressBar.style.width = pct + '%';
            if (vmPreviewDuration) vmPreviewDuration.textContent = formatSeconds(Math.floor(_vmPreviewAudio.currentTime));
        }
    };
    _vmPreviewAudio.onended = () => {
        _vmPreviewPlaying = false;
        if (vmPreviewPlayBtn) vmPreviewPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
        if (vmProgressBar)    vmProgressBar.style.width = '0%';
        if (vmPreviewDuration) vmPreviewDuration.textContent = formatSeconds(_vmSeconds);
    };
    _vmPreviewAudio.onloadedmetadata = () => {
        const dur = isFinite(_vmPreviewAudio.duration) ? Math.round(_vmPreviewAudio.duration) : _vmSeconds;
        if (vmPreviewDuration) vmPreviewDuration.textContent = formatSeconds(dur);
    };

    // Initial state
    if (vmPreviewDuration) vmPreviewDuration.textContent = formatSeconds(_vmSeconds);
    if (vmPreviewPlayBtn)  vmPreviewPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
    if (vmProgressBar)     vmProgressBar.style.width = '0%';
}

function _vmTogglePreview() {
    if (!_vmPreviewAudio) return;
    if (_vmPreviewPlaying) {
        _vmPreviewAudio.pause();
        _vmPreviewPlaying = false;
        if (vmPreviewPlayBtn) vmPreviewPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
    } else {
        const playPromise = _vmPreviewAudio.play();
        _vmPreviewPlaying = true;
        if (vmPreviewPlayBtn) vmPreviewPlayBtn.innerHTML = '<i class="fas fa-pause"></i>';
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch((err) => {
                console.warn('Voice preview play failed:', err);
                _vmPreviewPlaying = false;
                if (vmPreviewPlayBtn) vmPreviewPlayBtn.innerHTML = '<i class="fas fa-play"></i>';
            });
        }
    }
}

function _vmCancelRecording() {
    if (_vmMediaRecorder && _vmMediaRecorder.state === 'recording') {
        _vmMediaRecorder.onstop = null;  // prevent _vmOnRecordingStop from firing
        _vmMediaRecorder.stop();
    }
    clearInterval(_vmTimerInterval);
    if (_vmAnimFrame) { cancelAnimationFrame(_vmAnimFrame); _vmAnimFrame = null; }
    if (_vmStream)   { _vmStream.getTracks().forEach(t => t.stop()); _vmStream = null; }
    if (_vmAudioCtx) { try { _vmAudioCtx.close(); } catch (e) {} _vmAudioCtx = null; }
    if (socket && currentRoomID) {
        socket.emit('voice-recording-stop', { roomID: currentRoomID });
    }
    _vmReset();
}

function _vmDiscardPreview() {
    if (_vmPreviewAudio) { _vmPreviewAudio.pause(); _vmPreviewAudio = null; }
    _vmReset();
}

function _vmReset() {
    _vmMediaRecorder  = null;
    _vmAudioChunks    = [];
    _vmRecordedBlob   = null;
    _vmPreviewPlaying = false;
    _vmSeconds        = 0;
    clearInterval(_vmTimerInterval);
    if (vmBtn)            vmBtn.classList.remove('recording');
    if (vmRecordingBar)   vmRecordingBar.classList.add('hidden');
    if (vmPreviewBar)     vmPreviewBar.classList.add('hidden');
    if (vmProgressBar)    vmProgressBar.style.width = '0%';
    if (vmRecordingTimer) vmRecordingTimer.textContent = '0:00';
    // Reset live waveform bars to CSS-animated defaults
    document.querySelectorAll('#vm-live-waveform span').forEach(b => b.style.height = '');
}

function _vmSendVoice() {
    if (!_vmRecordedBlob || !socket || !currentRoomID) return;
    if (_vmPreviewAudio) { _vmPreviewAudio.pause(); }

    // Disable send to prevent double-send
    if (vmSendBtn) vmSendBtn.disabled = true;

    const duration = (_vmPreviewAudio && _vmPreviewAudio.duration && isFinite(_vmPreviewAudio.duration))
        ? Math.round(_vmPreviewAudio.duration)
        : _vmSeconds;

    const blobToConvert = _vmRecordedBlob;
    const reader = new FileReader();
    reader.onload = (ev) => {
        const base64Audio = ev.target.result; // data:audio/webm;base64,...
        const clientMsgId = 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);

        // Optimistic UI for sender
        const optimisticData = {
            msgId:         clientMsgId,
            messageId:     clientMsgId,
            id:            socket.id,
            nickname:      myNickname || 'Me',
            message:       '',
            audio:         base64Audio,
            audioDuration: duration,
            profilePic:    myProfilePic || null,
            replyTo:       replyingTo  || null
        };
        appendMessage(optimisticData, true);
        markOptimisticMsg(clientMsgId);
        clearReply();

        // Send to server → broadcast to all room members
        socket.emit('send-message', {
            msgId:         clientMsgId,
            messageId:     clientMsgId,
            roomID:        currentRoomID,
            nickname:      myNickname   || 'Anonymous',
            profilePic:    myProfilePic || null,
            message:       '',
            audio:         base64Audio,
            audioDuration: duration,
            replyTo:       replyingTo  || null
        });

        if (messagesContainer) messagesContainer.scrollTop = messagesContainer.scrollHeight;
        _vmReset();
        if (vmSendBtn) vmSendBtn.disabled = false;
    };
    reader.onerror = () => {
        if (vmSendBtn) vmSendBtn.disabled = false;
        alert('Failed to process audio. Please try again.');
    };
    reader.readAsDataURL(blobToConvert);
}

// ══════════════════════════════════════════════════════════════
//  End of Voice Message Feature
// ══════════════════════════════════════════════════════════════

class VoiceToTextEngine {
    constructor() {
        this.recognition = null;
        this.isRecording = false;
        this.isPaused = false;
        this.mediaStream = null;
        this.audioContext = null;
        this.analyser = null;
        this.animFrameId = null;
        this.timerInterval = null;
        this.restartTimeout = null;
        this.seconds = 0;
        this.finalTranscript = '';
        this.interimTranscript = '';
        this.selectedLang = localStorage.getItem('piktalk_v2t_lang') || 'auto';
        this.hasWebSpeech = (typeof window !== 'undefined') && (('webkitSpeechRecognition' in window) || ('SpeechRecognition' in window));
    }

    init() {
        if (v2tLangSelect) {
            v2tLangSelect.value = this.selectedLang;
            v2tLangSelect.addEventListener('change', (e) => {
                this.selectedLang = e.target.value;
                localStorage.setItem('piktalk_v2t_lang', this.selectedLang);
                if (this.isRecording) {
                    this.restartRecognition();
                }
            });
        }

        if (v2tMicBtn) {
            addFastClickListener(v2tMicBtn, () => {
                if (this.isRecording) {
                    this.stopAndKeepPreview();
                } else {
                    this.start();
                }
            });
        }

        if (v2tCancelBtn) {
            addFastClickListener(v2tCancelBtn, () => {
                this.cancel();
            });
        }

        if (v2tToggleRecBtn) {
            addFastClickListener(v2tToggleRecBtn, () => {
                if (this.isRecording && !this.isPaused) {
                    this.pause();
                } else if (this.isPaused) {
                    this.resume();
                } else {
                    this.start();
                }
            });
        }

        if (v2tSendBtn) {
            addFastClickListener(v2tSendBtn, () => {
                this.send();
            });
        }

        if (v2tPreviewTextarea) {
            v2tPreviewTextarea.addEventListener('input', () => {
                this.finalTranscript = v2tPreviewTextarea.value;
                this.interimTranscript = '';
            });
            v2tPreviewTextarea.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    this.send();
                }
            });
        }
    }

    getEffectiveLang() {
        if (this.selectedLang && this.selectedLang !== 'auto') {
            return this.selectedLang;
        }
        if (typeof navigator !== 'undefined') {
            if (navigator.languages && navigator.languages.length > 0) {
                return navigator.languages[0];
            }
            if (navigator.language) {
                return navigator.language;
            }
        }
        return 'en-US';
    }

    async start() {
        if (this.isRecording) return;
        this.isRecording = true;
        this.isPaused = false;
        this.seconds = 0;
        this.finalTranscript = (v2tPreviewTextarea && v2tPreviewTextarea.value.trim()) ? v2tPreviewTextarea.value.trim() : '';
        this.interimTranscript = '';

        // UI state update
        if (v2tPanel) v2tPanel.classList.remove('hidden');
        if (v2tMicBtn) v2tMicBtn.classList.add('recording');
        if (v2tStatusText) v2tStatusText.textContent = 'Listening...';
        if (v2tToggleText) v2tToggleText.textContent = 'Stop';
        if (v2tToggleRecBtn) {
            const icon = v2tToggleRecBtn.querySelector('i');
            if (icon) icon.className = 'fas fa-stop';
        }
        if (v2tTimer) v2tTimer.textContent = '0:00';

        // CRITICAL for iPhone Safari: Start SpeechRecognition SYNCHRONOUSLY inside user gesture
        // BEFORE any async getUserMedia call, and never hold a competing mic stream on iOS!
        this.startSpeechRecognition();

        // Notify room via socket (0ms latency typing/voice indicator)
        if (socket && currentRoomID) {
            const currentName = myNickname || (localStorage.getItem('piktalk_saved_profile') ? JSON.parse(localStorage.getItem('piktalk_saved_profile')).nickname : '') || 'Someone';
            socket.emit('voice-recording-start', {
                roomID: currentRoomID,
                nickname: currentName,
                profilePic: myProfilePic || null
            });
        }

        // Start timer
        if (this.timerInterval) clearInterval(this.timerInterval);
        this.timerInterval = setInterval(() => {
            if (!this.isPaused) {
                this.seconds++;
                if (v2tTimer) v2tTimer.textContent = formatSeconds(this.seconds);
                if (this.seconds % 2 === 0 && socket && currentRoomID) {
                    const currentName = myNickname || (localStorage.getItem('piktalk_saved_profile') ? JSON.parse(localStorage.getItem('piktalk_saved_profile')).nickname : '') || 'Someone';
                    socket.emit('voice-recording-start', { roomID: currentRoomID, nickname: currentName, profilePic: myProfilePic || null });
                }
                if (this.seconds >= 180) {
                    this.stopAndKeepPreview();
                }
            }
        }, 1000);

        // On iOS, running getUserMedia alongside SpeechRecognition breaks mic capture.
        // Use ambient wave on iOS, and live mic analyser on desktop/Android.
        if (_isIOSDevice()) {
            this.startVisualizer(null);
        } else {
            try {
                if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
                    this.mediaStream = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            echoCancellation: true,
                            noiseSuppression: false,
                            autoGainControl: true
                        }
                    });
                    if (this.isRecording) this.startVisualizer(this.mediaStream);
                }
            } catch (e) {
                this.startVisualizer(null);
            }
        }

        // Only auto-focus preview box on desktop so iOS keyboard doesn't cover the chat while speaking
        if (!_isMobileUA()) {
            setTimeout(() => {
                if (v2tPreviewTextarea) v2tPreviewTextarea.focus();
            }, 100);
        }
    }

    startSpeechRecognition() {
        const SpeechRec = (typeof window !== 'undefined') ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
        if (!SpeechRec) {
            console.warn('Web Speech API not natively supported on this browser.');
            if (v2tStatusText) v2tStatusText.textContent = 'Speak or type your message';
            return;
        }

        // Always cleanly tear down the old instance before creating a new one
        if (this.recognition) {
            this.recognition.onstart = null;
            this.recognition.onresult = null;
            this.recognition.onerror = null;
            this.recognition.onend = null;
            this.recognition.onsoundstart = null;
            this.recognition.onsoundend = null;
            try { this.recognition.abort(); } catch(e){}
            this.recognition = null;
        }

        if (!this.isRecording || this.isPaused) return;

        try {
            const rec = new SpeechRec();
            this.recognition = rec;

            rec.continuous = true;
            rec.interimResults = true;
            rec.maxAlternatives = 1;
            rec.lang = this.getEffectiveLang();

            rec.onstart = () => {
                if (v2tStatusText && this.isRecording && !this.isPaused) {
                    v2tStatusText.textContent = 'Listening...';
                }
            };

            rec.onsoundstart = () => {
                if (v2tStatusText && this.isRecording && !this.isPaused) {
                    v2tStatusText.textContent = 'Hearing you...';
                }
            };

            rec.onsoundend = () => {
                if (v2tStatusText && this.isRecording && !this.isPaused) {
                    v2tStatusText.textContent = 'Listening...';
                }
            };

            rec.onresult = (event) => {
                // Clear any pending silence-gap flush timer
                if (this._silenceTimer) { clearTimeout(this._silenceTimer); this._silenceTimer = null; }

                let interim = '';
                for (let i = event.resultIndex; i < event.results.length; i++) {
                    const res = event.results[i];
                    if (!res || !res.length) continue;
                    const transcript = res[0].transcript;
                    if (res.isFinal) {
                        const cleaned = transcript.trim();
                        if (cleaned) this.appendFinalText(cleaned);
                    } else {
                        interim += transcript;
                    }
                }
                this.interimTranscript = interim;
                this.updatePreviewText();

                // If interim text stalls for 2.5 s with no final event, rescue it as final
                if (interim.trim()) {
                    this._silenceTimer = setTimeout(() => {
                        if (this.interimTranscript && this.interimTranscript.trim()) {
                            this.appendFinalText(this.interimTranscript.trim());
                            this.interimTranscript = '';
                        }
                    }, 2500);
                }
            };

            rec.onerror = (event) => {
                if (event.error === 'no-speech') {
                    // Flush interim on silence gap — onend will restart
                    if (this.interimTranscript && this.interimTranscript.trim()) {
                        this.appendFinalText(this.interimTranscript.trim());
                        this.interimTranscript = '';
                    }
                    if (v2tStatusText && this.isRecording && !this.isPaused) {
                        v2tStatusText.textContent = 'Listening...';
                    }
                    return;
                }
                if (event.error === 'not-allowed') {
                    alert('Microphone access was not granted. Please allow microphone access in your browser settings.');
                    this.cancel();
                    return;
                }
                if (event.error === 'aborted') return; // intentional abort
                console.warn('Speech recognition notice:', event.error);
                // onend will handle restart
            };

            rec.onend = () => {
                // Guard: ignore if this is a stale instance
                if (rec !== this.recognition) return;

                // Flush any lingering interim so no spoken word is ever lost
                if (this.interimTranscript && this.interimTranscript.trim()) {
                    this.appendFinalText(this.interimTranscript.trim());
                    this.interimTranscript = '';
                }

                // Restart with a small delay to avoid InvalidStateError rapid loops
                if (this.isRecording && !this.isPaused) {
                    if (this.restartTimeout) clearTimeout(this.restartTimeout);
                    this.restartTimeout = setTimeout(() => {
                        if (this.isRecording && !this.isPaused) {
                            this.startSpeechRecognition();
                        }
                    }, 80);
                }
            };

            rec.start();
        } catch(err) {
            console.error('Failed to start SpeechRecognition:', err);
            if (this.isRecording && !this.isPaused) {
                if (this.restartTimeout) clearTimeout(this.restartTimeout);
                this.restartTimeout = setTimeout(() => this.startSpeechRecognition(), 300);
            }
        }
    }

    appendFinalText(phrase) {
        if (!phrase) return;
        const trimmed = phrase.trim();
        if (!trimmed) return;
        // Read actual textarea value as source of truth (user may have edited it)
        let base = v2tPreviewTextarea ? v2tPreviewTextarea.value.trim() : this.finalTranscript.trim();
        if (!base) {
            // Capitalize first letter only
            this.finalTranscript = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
        } else {
            // Only skip if EXACTLY the same phrase was just appended (prevents duplicate on rapid restart)
            const lastChunk = base.split(' ').slice(-trimmed.split(' ').length).join(' ');
            if (lastChunk.toLowerCase() === trimmed.toLowerCase()) {
                this.finalTranscript = base; // skip exact duplicate
            } else {
                this.finalTranscript = base + ' ' + trimmed;
            }
        }
        this.interimTranscript = '';
        this.updatePreviewText();
    }

    updatePreviewText() {
        if (!v2tPreviewTextarea) return;
        let text = this.finalTranscript ? this.finalTranscript.trim() : '';
        if (this.interimTranscript && this.interimTranscript.trim()) {
            text = (text ? (text + ' ') : '') + this.interimTranscript.trim();
        }
        v2tPreviewTextarea.value = text;
        v2tPreviewTextarea.scrollTop = v2tPreviewTextarea.scrollHeight;
    }

    restartRecognitionSafely() {
        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
            if (this.isRecording && !this.isPaused) {
                try {
                    if (this.recognition) {
                        this.recognition.start();
                    } else {
                        this.startSpeechRecognition();
                    }
                } catch (err) {
                    if (err.name !== 'InvalidStateError') {
                        this.startSpeechRecognition();
                    }
                }
            }
        }, 50);
    }

    restartRecognition() {
        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        if (this.recognition) {
            try { this.recognition.abort(); } catch(e){}
            this.recognition = null;
        }
        if (this.isRecording && !this.isPaused) {
            this.startSpeechRecognition();
        }
    }

    pause() {
        this.isPaused = true;
        if (this.interimTranscript && this.interimTranscript.trim()) {
            this.appendFinalText(this.interimTranscript.trim());
            this.interimTranscript = '';
        }
        if (this.recognition) {
            try { this.recognition.stop(); } catch(e){}
        }
        if (v2tStatusText) v2tStatusText.textContent = 'Paused';
        if (v2tToggleText) v2tToggleText.textContent = 'Resume';
        if (v2tToggleRecBtn) {
            const icon = v2tToggleRecBtn.querySelector('i');
            if (icon) icon.className = 'fas fa-microphone';
        }
        if (socket && currentRoomID) socket.emit('voice-recording-stop', { roomID: currentRoomID });
    }

    resume() {
        this.isPaused = false;
        if (v2tStatusText) v2tStatusText.textContent = 'Listening...';
        if (v2tToggleText) v2tToggleText.textContent = 'Stop';
        if (v2tToggleRecBtn) {
            const icon = v2tToggleRecBtn.querySelector('i');
            if (icon) icon.className = 'fas fa-stop';
        }
        this.startSpeechRecognition();
    }

    stopAndKeepPreview() {
        if (this.interimTranscript && this.interimTranscript.trim()) {
            this.appendFinalText(this.interimTranscript.trim());
            this.interimTranscript = '';
        }
        this.cleanupRecording();
        if (v2tStatusText) v2tStatusText.textContent = 'Finished • Edit or Send';
        if (v2tToggleText) v2tToggleText.textContent = 'Record Again';
        if (v2tToggleRecBtn) {
            const icon = v2tToggleRecBtn.querySelector('i');
            if (icon) icon.className = 'fas fa-microphone';
        }
    }

    cancel() {
        this.cleanupRecording();
        if (v2tPanel) v2tPanel.classList.add('hidden');
        if (v2tPreviewTextarea) v2tPreviewTextarea.value = '';
        this.finalTranscript = '';
        this.interimTranscript = '';
        if (messageInput && !messageInput.disabled) messageInput.focus();
    }

    send() {
        if (this.interimTranscript && this.interimTranscript.trim()) {
            this.appendFinalText(this.interimTranscript.trim());
            this.interimTranscript = '';
        }
        const text = (v2tPreviewTextarea ? v2tPreviewTextarea.value : this.finalTranscript).trim();
        if (!text) {
            alert('Please speak or type a message before sending.');
            return;
        }

        // Clean up recording
        this.cleanupRecording();
        if (v2tPanel) v2tPanel.classList.add('hidden');
        if (v2tPreviewTextarea) v2tPreviewTextarea.value = '';
        this.finalTranscript = '';
        this.interimTranscript = '';

        // Populate messageInput and trigger standard sendMessage()
        if (messageInput) {
            messageInput.value = text;
            window._nextMsgIsV2T = true; // flag so sendMessage() attaches isV2T to the payload
            sendMessage();
        }
    }

    cleanupRecording() {
        this.isRecording = false;
        this.isPaused = false;
        if (this.timerInterval) { clearInterval(this.timerInterval); this.timerInterval = null; }
        if (this.restartTimeout) { clearTimeout(this.restartTimeout); this.restartTimeout = null; }
        if (this._silenceTimer) { clearTimeout(this._silenceTimer); this._silenceTimer = null; }
        if (this.recognition) {
            this.recognition.onstart = null;
            this.recognition.onresult = null;
            this.recognition.onerror = null;
            this.recognition.onend = null;
            this.recognition.onsoundstart = null;
            this.recognition.onsoundend = null;
            try { this.recognition.abort(); } catch(e){}
            this.recognition = null;
        }
        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach(t => t.stop());
            this.mediaStream = null;
        }
        if (this.audioContext) {
            try { this.audioContext.close(); } catch(e){}
            this.audioContext = null;
        }
        if (this.animFrameId) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
        }
        if (v2tMicBtn) v2tMicBtn.classList.remove('recording');
        if (socket && currentRoomID) socket.emit('voice-recording-stop', { roomID: currentRoomID });
    }

    startVisualizer(stream) {
        if (!v2tWaveformCanvas) return;
        const canvas = v2tWaveformCanvas;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        try {
            let bufferLength = 16;
            let dataArray = new Uint8Array(bufferLength);
            this.analyser = null;

            if (stream) {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (AudioCtx) {
                    this.audioContext = new AudioCtx();
                    if (this.audioContext.state === 'suspended') {
                        this.audioContext.resume().catch(() => {});
                    }
                    const source = this.audioContext.createMediaStreamSource(stream);
                    this.analyser = this.audioContext.createAnalyser();
                    this.analyser.fftSize = 64;
                    this.analyser.smoothingTimeConstant = 0.8;
                    source.connect(this.analyser);
                    bufferLength = this.analyser.frequencyBinCount;
                    dataArray = new Uint8Array(bufferLength);
                }
            }

            const barCount = 30;
            const smoothedHeights = new Float32Array(barCount).fill(4);
            let phase = 0;

            const draw = () => {
                if (!this.isRecording) return;
                this.animFrameId = requestAnimationFrame(draw);

                const width = canvas.width = canvas.offsetWidth || 280;
                const height = canvas.height = canvas.offsetHeight || 38;

                ctx.clearRect(0, 0, width, height);

                if (this.isPaused) {
                    return;
                }

                let normalizedVol = 0.25;
                if (this.analyser) {
                    this.analyser.getByteFrequencyData(dataArray);
                    let sum = 0;
                    for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
                    normalizedVol = Math.min(1, (sum / bufferLength) / 140);
                }

                phase += 0.07;

                const isLight = document.body.classList.contains('light-mode');
                const barSpacing = 3;
                const totalSpacing = (barCount - 1) * barSpacing;
                const barWidth = Math.max(3, (width - totalSpacing - 16) / barCount);
                const startX = (width - (barCount * barWidth + totalSpacing)) / 2;

                // Create sleek linear gradient across the waveform
                const grad = ctx.createLinearGradient(0, 0, width, 0);
                if (isLight) {
                    grad.addColorStop(0, '#6366f1');
                    grad.addColorStop(0.5, '#a855f7');
                    grad.addColorStop(1, '#ec4899');
                } else {
                    grad.addColorStop(0, '#818cf8');
                    grad.addColorStop(0.5, '#c084fc');
                    grad.addColorStop(1, '#f43f5e');
                }

                ctx.save();
                ctx.fillStyle = grad;
                ctx.shadowColor = isLight ? 'rgba(99, 102, 241, 0.35)' : 'rgba(168, 85, 247, 0.45)';
                ctx.shadowBlur = 6;

                for (let i = 0; i < barCount; i++) {
                    const freqIdx = Math.floor(Math.abs(i - barCount / 2) / (barCount / 2) * (bufferLength - 1));
                    const freqVal = this.analyser
                        ? ((dataArray[freqIdx] || 0) / 255)
                        : (0.25 + 0.25 * Math.sin(phase * 1.4 + i * 0.45));

                    const bell = Math.sin((i / (barCount - 1)) * Math.PI);
                    const envelope = 0.45 + 0.55 * bell;
                    const idleWave = Math.sin(phase + i * 0.3) * 0.5 + Math.cos(phase * 0.8 + i * 0.2) * 0.3;
                    const idleHeight = (4 + idleWave * 3) * (0.6 + 0.4 * bell);
                    const activeHeight = (freqVal * 0.7 + normalizedVol * 0.3) * (height * 0.82) * envelope;
                    const targetHeight = Math.max(4, Math.min(height * 0.88, idleHeight + activeHeight));

                    smoothedHeights[i] += (targetHeight - smoothedHeights[i]) * 0.22;

                    const bHeight = smoothedHeights[i];
                    const x = startX + i * (barWidth + barSpacing);
                    const y = (height - bHeight) / 2;
                    const radius = barWidth / 2;

                    ctx.beginPath();
                    if (ctx.roundRect) {
                        ctx.roundRect(x, y, barWidth, bHeight, radius);
                    } else {
                        ctx.rect(x, y, barWidth, bHeight);
                    }
                    ctx.fill();
                }

                ctx.restore();
            };
            draw();
        } catch(e) {
            console.warn('Visualizer setup error:', e);
        }
    }
}

// ── File Attachment Send ──
function _getFileIcon(mimeType, name) {
    if (!mimeType) mimeType = '';
    if (!name) name = '';
    if (mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) return 'fa-file-pdf';
    if (mimeType.includes('word') || name.match(/\.docx?$/i)) return 'fa-file-word';
    if (mimeType.includes('excel') || name.match(/\.xlsx?$/i)) return 'fa-file-excel';
    if (mimeType.includes('powerpoint') || name.match(/\.pptx?$/i)) return 'fa-file-powerpoint';
    if (mimeType.includes('zip') || name.match(/\.(zip|rar|7z|tar|gz)$/i)) return 'fa-file-zipper';
    if (mimeType.includes('text') || name.match(/\.(txt|md|csv|json|js|html|css)$/i)) return 'fa-file-lines';
    if (mimeType.includes('audio') || name.match(/\.(mp3|wav|ogg|m4a|aac|flac|wma)$/i)) return 'fa-music';
    if (mimeType.includes('video') || name.match(/\.(mp4|webm|mov|avi|mkv)$/i)) return 'fa-file-video';
    return 'fa-file';
}

function _formatFileSize(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + ' MB';
    return (bytes / 1073741824).toFixed(2) + ' GB';
}

// -- File Upload: XHR chunked, real progress, works on Render --
// Each file is split into 5 MB chunks, each POSTed via XHR with FormData.
// /upload/init -> /upload/chunk (x N) -> /upload/finalize -> socket emit URL
const _FILE_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB per chunk

function _uploadChunkXHR(sessionId, chunkIndex, chunkBlob, onProgress) {
    return new Promise(function(resolve, reject) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', '/upload/chunk?sessionId=' + sessionId + '&i=' + chunkIndex, true);
        xhr.timeout = 300000;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        if (onProgress) {
            xhr.upload.onprogress = function(e) { if (e.lengthComputable) onProgress(e.loaded, e.total); };
        }
        xhr.onload = function() {
            if (xhr.status >= 200 && xhr.status < 300) {
                try { resolve(JSON.parse(xhr.responseText)); } catch(e) { resolve({}); }
            } else {
                reject(new Error('Chunk ' + chunkIndex + ' HTTP ' + xhr.status + ': ' + xhr.responseText));
            }
        };
        xhr.onerror = function() { reject(new Error('Chunk ' + chunkIndex + ' network error')); };
        xhr.ontimeout = function() { reject(new Error('Chunk ' + chunkIndex + ' timed out')); };
        xhr.send(chunkBlob);
    });
}

async function sendFileAttachment(file) {
    if (!socket || !currentRoomID) { alert('Not connected to chat room.'); return; }
    if (file.size > 1 * 1024 * 1024 * 1024) { alert('File too large (Max 1 GB)'); return; }

    const currentName = myNickname || (localStorage.getItem('piktalk_saved_profile') ? JSON.parse(localStorage.getItem('piktalk_saved_profile')).nickname : '') || 'Someone';
    const optMsgId = '_opt_file_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);

    const optimisticData = {
        msgId: optMsgId,
        id: socket.id,
        nickname: myNickname || 'Me',
        message: '',
        file: { name: file.name, size: file.size, type: file.type || 'application/octet-stream', url: null, uploading: true },
        profilePic: myProfilePic || null,
        replyTo: replyingTo || null
    };
    appendMessage(optimisticData, true);
    markOptimisticMsg(optMsgId);
    emitMyStopTyping();
    clearReply();
    if (aiRepliesBar) aiRepliesBar.classList.add('hidden');

    const updateProgress = (pct) => {
        const optEl = messagesContainer && messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(optMsgId)}"]`);
        if (optEl) {
            const bar = optEl.querySelector('.file-upload-progress-bar');
            const lbl = optEl.querySelector('.file-upload-pct');
            if (bar) bar.style.width = pct + '%';
            if (lbl) lbl.textContent = Math.round(pct) + '%';
        }
    };

    const removeOptimistic = () => {
        const optEl = messagesContainer && messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(optMsgId)}"]`);
        if (optEl) optEl.remove();
    };

    const finalizeOptimistic = (fileUrl) => {
        const optEl = messagesContainer && messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(optMsgId)}"]`);
        if (optEl) {
            const progWrap = optEl.querySelector('.file-upload-progress-wrap');
            if (progWrap) progWrap.style.display = 'none';
            const uploadingLbl = optEl.querySelector('.file-uploading-label');
            if (uploadingLbl) uploadingLbl.style.display = 'none';
            const info = optEl.querySelector('.file-attach-info');
            if (info && !info.querySelector('.pdf-preview-link') && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name))) {
                const link = document.createElement('a');
                link.className = 'pdf-preview-link';
                link.href = fileUrl;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.style.cssText = 'font-size:0.75rem;color:var(--primary);display:inline-flex;align-items:center;gap:4px;margin-top:4px;text-decoration:none;font-weight:600;';
                link.innerHTML = '<i class="fas fa-eye"></i> Open PDF';
                info.appendChild(link);
            }
            optEl.querySelectorAll('a[data-fileurl]').forEach(a => { a.href = fileUrl; a.removeAttribute('data-fileurl'); });
            optEl.querySelectorAll('audio[data-fileurl]').forEach(a => { a.src = fileUrl; a.removeAttribute('data-fileurl'); });
        }
    };

    try {
        const totalChunks = Math.max(1, Math.ceil(file.size / _FILE_CHUNK_SIZE));
        updateProgress(1);

        // STEP 1: Init session via XHR
        const initXhr = new XMLHttpRequest();
        const sessionId = await new Promise(function(resolve, reject) {
            initXhr.open('POST',
                '/upload/init?name=' + encodeURIComponent(file.name) +
                '&type=' + encodeURIComponent(file.type || 'application/octet-stream') +
                '&size=' + file.size +
                '&chunks=' + totalChunks, true);
            initXhr.timeout = 15000;
            initXhr.onload = function() {
                if (initXhr.status >= 200 && initXhr.status < 300) {
                    try { resolve(JSON.parse(initXhr.responseText).sessionId); }
                    catch(e) { reject(new Error('Init parse error: ' + initXhr.responseText)); }
                } else {
                    reject(new Error('Init HTTP ' + initXhr.status + ': ' + initXhr.responseText));
                }
            };
            initXhr.onerror = function() { reject(new Error('Init network error')); };
            initXhr.ontimeout = function() { reject(new Error('Init timed out')); };
            initXhr.send();
        });
        updateProgress(2);
        console.log('[upload] session:', sessionId, 'chunks:', totalChunks);

        // STEP 2: Upload chunks one by one with real XHR progress
        let bytesUploaded = 0;
        for (let i = 0; i < totalChunks; i++) {
            const start = i * _FILE_CHUNK_SIZE;
            const end = Math.min(start + _FILE_CHUNK_SIZE, file.size);
            const chunk = file.slice(start, end);
            const chunkSize = end - start;
            let uploaded = false;
            for (let attempt = 0; attempt < 4 && !uploaded; attempt++) {
                try {
                    const prevBytes = bytesUploaded;
                    await _uploadChunkXHR(sessionId, i, chunk, function(loaded) {
                        updateProgress(2 + ((prevBytes + loaded) / file.size) * 92);
                    });
                    uploaded = true;
                    bytesUploaded += chunkSize;
                    updateProgress(2 + (bytesUploaded / file.size) * 92);
                    console.log('[upload] chunk', i + 1, '/', totalChunks, 'done');
                } catch(e) {
                    console.error('[upload] chunk', i, 'attempt', attempt, ':', e.message);
                    if (attempt >= 3) throw new Error('Chunk ' + i + ' failed after 4 attempts: ' + e.message);
                    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
                }
            }
        }
        updateProgress(96);

        // STEP 3: Finalize via XHR
        const finalXhr = new XMLHttpRequest();
        const result = await new Promise(function(resolve, reject) {
            finalXhr.open('POST', '/upload/finalize?sessionId=' + sessionId, true);
            finalXhr.timeout = 60000;
            finalXhr.onload = function() {
                if (finalXhr.status >= 200 && finalXhr.status < 300) {
                    try { resolve(JSON.parse(finalXhr.responseText)); }
                    catch(e) { reject(new Error('Finalize parse: ' + finalXhr.responseText)); }
                } else {
                    reject(new Error('Finalize HTTP ' + finalXhr.status + ': ' + finalXhr.responseText));
                }
            };
            finalXhr.onerror = function() { reject(new Error('Finalize network error')); };
            finalXhr.ontimeout = function() { reject(new Error('Finalize timed out')); };
            finalXhr.send();
        });
        updateProgress(100);
        console.log('[upload] finalized:', result.url);

        // STEP 4: Update sender UI + broadcast URL to all room members via socket
        finalizeOptimistic(result.url);
        socket.emit('send-message', {
            roomID: currentRoomID,
            nickname: currentName,
            profilePic: myProfilePic || null,
            message: '',
            file: {
                name: file.name,
                size: file.size,
                type: file.type || 'application/octet-stream',
                url: result.url
            },
            replyTo: replyingTo || null,
            msgId: optMsgId
        });

    } catch(err) {
        console.error('[upload] fatal error:', err);
        alert('File upload failed: ' + (err.message || 'Network error') + '\n\nPlease check your connection and try again.');
        removeOptimistic();
    }
}

// ── Poll Creation & Voting Engine ──
function openPollModal() {
    if (!pollModal) return;
    pollModal.classList.add('active');
    document.body.classList.add('modal-open');
    if (pollQuestionInput) {
        pollQuestionInput.value = '';
        setTimeout(() => pollQuestionInput.focus(), 300);
    }
    if (pollOptionsList) {
        pollOptionsList.innerHTML = `
            <div class="poll-option-row">
                <i class="fas fa-circle-dot poll-opt-icon"></i>
                <input type="text" class="poll-option-input" placeholder="Option 1" maxlength="60" autocomplete="off">
            </div>
            <div class="poll-option-row">
                <i class="fas fa-circle-dot poll-opt-icon"></i>
                <input type="text" class="poll-option-input" placeholder="Option 2" maxlength="60" autocomplete="off">
            </div>
        `;
    }
    if (pollMultipleToggle) pollMultipleToggle.checked = false;
    if (pollError) pollError.classList.add('hidden');
}

function closePollModal() {
    if (pollModal) pollModal.classList.remove('active');
    document.body.classList.remove('modal-open');
    if (pollError) pollError.classList.add('hidden');
}

function addPollOptionRow() {
    if (!pollOptionsList) return;
    const rows = pollOptionsList.querySelectorAll('.poll-option-row');
    if (rows.length >= 10) {
        alert('Maximum 10 options allowed in a poll.');
        return;
    }
    const idx = rows.length + 1;
    const row = document.createElement('div');
    row.className = 'poll-option-row';
    row.innerHTML = `
        <i class="fas fa-circle-dot poll-opt-icon"></i>
        <input type="text" class="poll-option-input" placeholder="Option ${idx}" maxlength="60" autocomplete="off">
        <button type="button" class="poll-opt-remove" title="Remove option"><i class="fas fa-xmark"></i></button>
    `;
    const removeBtn = row.querySelector('.poll-opt-remove');
    if (removeBtn) {
        addFastClickListener(removeBtn, () => {
            row.remove();
            pollOptionsList.querySelectorAll('.poll-option-row').forEach((r, i) => {
                const inp = r.querySelector('.poll-option-input');
                if (inp && !inp.value) inp.placeholder = `Option ${i + 1}`;
            });
        });
    }
    pollOptionsList.appendChild(row);
    const newInp = row.querySelector('.poll-option-input');
    if (newInp) newInp.focus();
}

function submitPoll() {
    if (!socket || !currentRoomID) { alert('Not connected.'); return; }
    const question = (pollQuestionInput ? pollQuestionInput.value.trim() : '');
    if (!question) {
        if (pollError) { pollError.textContent = 'Please enter a poll question.'; pollError.classList.remove('hidden'); }
        if (pollQuestionInput) pollQuestionInput.focus();
        return;
    }

    const optInputs = pollOptionsList ? pollOptionsList.querySelectorAll('.poll-option-input') : [];
    const options = [];
    optInputs.forEach(inp => {
        const val = inp.value.trim();
        if (val) options.push({ text: val, votes: [] });
    });

    if (options.length < 2) {
        if (pollError) { pollError.textContent = 'Please enter at least 2 options.'; pollError.classList.remove('hidden'); }
        return;
    }

    const allowMultiple = pollMultipleToggle ? pollMultipleToggle.checked : false;

    socket.emit('send-message', {
        roomID: currentRoomID,
        nickname: myNickname || 'Anonymous',
        profilePic: myProfilePic || null,
        message: '',
        poll: {
            question,
            options,
            allowMultiple,
            voters: {}
        },
        replyTo: replyingTo || null
    });

    clearReply();
    closePollModal();
}

function _renderPollCardHTML(msgId, poll, isMine) {
    const totalVotes = Object.values(poll.voters || {}).reduce((acc, userVotes) => acc + (userVotes ? userVotes.length : 0), 0);
    const myVotes = (poll.voters && socket && poll.voters[socket.id]) || [];

    const optionsHTML = (poll.options || []).map((opt, idx) => {
        const optVotes = (opt.votes && opt.votes.length) || 0;
        const pct = totalVotes > 0 ? Math.round((optVotes / totalVotes) * 100) : 0;
        const isVoted = myVotes.includes(idx);
        const radioClass = poll.allowMultiple ? 'poll-radio-dot multi' : 'poll-radio-dot';

        return `
            <div class="poll-option-card ${isVoted ? 'voted' : ''}" onclick="window._handlePollVote && window._handlePollVote('${msgId}', ${idx})">
                <div class="poll-option-progress" style="width: ${pct}%;"></div>
                <div class="poll-option-content">
                    <div class="poll-option-left">
                        <div class="${radioClass}"></div>
                        <span class="poll-option-text">${escapeHtml(opt.text)}</span>
                    </div>
                    <span class="poll-option-stats">${optVotes > 0 ? `${optVotes} (${pct}%)` : ''}</span>
                </div>
            </div>
        `;
    }).join('');

    return `
        <div class="poll-msg-header">
            <i class="fas fa-chart-simple poll-msg-icon"></i>
            <span class="poll-msg-question">${escapeHtml(poll.question)}</span>
        </div>
        <div class="poll-msg-type">
            <i class="fas ${poll.allowMultiple ? 'fa-check-double' : 'fa-check'}"></i>
            ${poll.allowMultiple ? 'Select one or more' : 'Select 1 option'}
        </div>
        <div class="poll-msg-options">
            ${optionsHTML}
        </div>
        <div class="poll-msg-footer">
            <span>${totalVotes} ${totalVotes === 1 ? 'vote' : 'votes'}</span>
            <span>Tap option to vote</span>
        </div>
    `;
}

function _handlePollVote(msgId, optionIndex) {
    const poll = _pollData[msgId];
    if (!poll || !socket || !currentRoomID) return;
    
    socket.emit('vote-poll', {
        msgId,
        optionIndex,
        roomID: currentRoomID
    });
}

// Expose poll handlers to window for inline onclick handlers
window._handlePollVote = _handlePollVote;
window.openPollModal = openPollModal;
window.closePollModal = closePollModal;
window.submitPoll = submitPoll;

// ── Multilingual Message Translation Controller ──
async function translateMessage(msgId, text, targetLang = null) {
    if (!msgId || !text) return;
    const msgEl = messagesContainer ? messagesContainer.querySelector(`.message[data-msg-id="${safeCssEscape(msgId)}"]`) : null;
    if (!msgEl) return;

    let target = targetLang || localStorage.getItem('piktalk_translate_lang') || 'en';
    if (!target || target === 'auto') target = 'en';

    let transBox = msgEl.querySelector('.message-translation-box');
    if (!transBox) {
        transBox = document.createElement('div');
        transBox.className = 'message-translation-box';
        const bubbleWrapper = msgEl.querySelector('.bubble-wrapper') || msgEl.querySelector('.message-content') || msgEl;
        bubbleWrapper.appendChild(transBox);
    }

    const langNames = {
        'en': 'English', 'gu': 'Gujarati', 'hi': 'Hindi', 'es': 'Spanish',
        'fr': 'French', 'de': 'German', 'ar': 'Arabic', 'mr': 'Marathi',
        'bn': 'Bengali', 'ta': 'Tamil', 'te': 'Telugu', 'kn': 'Kannada',
        'ml': 'Malayalam', 'pa': 'Punjabi', 'ur': 'Urdu', 'zh': 'Chinese',
        'ja': 'Japanese', 'ko': 'Korean', 'pt': 'Portuguese', 'ru': 'Russian',
        'it': 'Italian', 'tr': 'Turkish'
    };

    const targetKey = target.split('-')[0].toLowerCase();
    const targetDisplayName = langNames[targetKey] || target;

    transBox.innerHTML = `
        <div class="translation-meta-bar">
            <span><i class="fas fa-spinner fa-spin"></i> Translating to ${targetDisplayName}...</span>
        </div>
    `;

    try {
        const response = await fetch('/api/translate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, targetLang: targetKey })
        });

        const data = await response.json();
        if (data && data.success && data.translatedText) {
            transBox.innerHTML = `
                <div class="translation-meta-bar">
                    <span><i class="fas fa-language"></i> Translated (${targetDisplayName})</span>
                    <button type="button" class="translation-close-btn" title="Hide Translation"><i class="fas fa-times"></i></button>
                </div>
                <div class="translation-content">${escapeHtml(data.translatedText)}</div>
            `;
            const closeBtn = transBox.querySelector('.translation-close-btn');
            if (closeBtn) {
                closeBtn.addEventListener('click', () => transBox.remove());
            }
        } else {
            transBox.innerHTML = `
                <div class="translation-meta-bar" style="color:#ef4444;">
                    <span><i class="fas fa-circle-exclamation"></i> Translation unavailable</span>
                    <button type="button" class="translation-close-btn"><i class="fas fa-times"></i></button>
                </div>
            `;
            const closeBtn = transBox.querySelector('.translation-close-btn');
            if (closeBtn) closeBtn.addEventListener('click', () => transBox.remove());
        }
    } catch(err) {
        console.error('Translation error:', err);
        transBox.remove();
    }
}

function applyTheme(theme) {
    const isLight = (theme === 'light');
    if (isLight) {
        document.body.classList.add('light-mode');
        document.documentElement.classList.add('light-mode-active');
    } else {
        document.body.classList.remove('light-mode');
        document.documentElement.classList.remove('light-mode-active');
    }
    const icon = isLight ? '<i class="fas fa-moon"></i>' : '<i class="fas fa-sun"></i>';
    if (themeToggle && !themeToggle.querySelector('.theme-icon-dark')) themeToggle.innerHTML = icon;
    if (homeThemeToggle && !homeThemeToggle.querySelector('.theme-icon-dark')) homeThemeToggle.innerHTML = icon;
    updateThemeColor();
}

function toggleTheme() {
    const isCurrentlyLight = document.body.classList.contains('light-mode');
    const newTheme = isCurrentlyLight ? 'dark' : 'light';
    applyTheme(newTheme);
    localStorage.setItem('theme', newTheme);
}

function showHome() {
    document.body.classList.remove('home-keyboard-active');
    document.body.classList.remove('keyboard-active');
    [homeView, chatView, nicknameModal, createRoomModal, passwordModal, roomNotFoundModal].forEach(v => { if (v) v.classList.remove('active'); });
    // Remove connecting overlay if present
    const existingOverlay = document.getElementById('connecting-overlay');
    if (existingOverlay) existingOverlay.remove();
    if (homeView) homeView.classList.add('active');
    updateInputsState();
    updateThemeColor();
}

// ── Instant connecting overlay shown before socket handshakes ──
function showConnectingOverlay(roomID) {
    // Hide home so user doesn't see it flash
    if (homeView) homeView.classList.remove('active');

    let overlay = document.getElementById('connecting-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'connecting-overlay';
        overlay.innerHTML = `
            <div class="connecting-box">
                <div class="connecting-spinner"></div>
                <div class="connecting-room-id">Room: <strong>${roomID}</strong></div>
                <div class="connecting-status">Connecting to room&hellip;</div>
                <button id="connecting-cancel-btn" class="btn btn-secondary" style="margin-top: 10px; font-size: 0.85rem; padding: 6px 12px; display: none;">Go Back</button>
            </div>`;
        document.body.appendChild(overlay);

        // Show cancel button and update status if it takes more than 4 seconds
        setTimeout(() => {
            const cancelBtn = document.getElementById('connecting-cancel-btn');
            if (cancelBtn) {
                cancelBtn.style.display = 'block';
                cancelBtn.onclick = () => {
                    hideConnectingOverlay();
                    showHome();
                    window.history.pushState({}, '', '/');
                };
            }
            const statusEl = overlay.querySelector('.connecting-status');
            if (statusEl) {
                statusEl.textContent = 'Server is waking up, please wait&hellip;';
            }
        }, 4000);
    }
}

function hideConnectingOverlay() {
    const overlay = document.getElementById('connecting-overlay');
    if (overlay) {
        overlay.style.opacity = '0';
        overlay.style.transition = 'opacity 0.25s ease';
        setTimeout(() => overlay.remove(), 300);
    }
}

function showChat() {
    [homeView, chatView, nicknameModal, createRoomModal, passwordModal, roomNotFoundModal].forEach(v => { if (v) v.classList.remove('active'); });
    if (chatView) chatView.classList.add('active');
    if (roomDisplayId) roomDisplayId.textContent = `Room: ${currentRoomID}`;
    
    let shareUrl = window.location.href;
    if (window.location.hostname === 'localhost' && serverIP) {
        shareUrl = `http://${serverIP}:${serverPort}/chat/${currentRoomID}`;
    }
    if (roomLinkInput) roomLinkInput.value = shareUrl;
    if (onlineStatus) {
        onlineStatus.textContent = '1 online';
        onlineStatus.style.color = 'var(--accent)';
    }
    // Show invite button by default — visible to all members
    if (inviteBtn) inviteBtn.style.display = '';

    // Instant members render before server roundtrip
    if (!_cachedRoomUsers || _cachedRoomUsers.length === 0) {
        _cachedRoomUsers = [{
            id: (socket && socket.id) || 'me',
            nickname: myNickname || 'You',
            profilePic: myProfilePic || null,
            isAdmin: amIAdmin
        }];
    }
    updateMembersList(_cachedRoomUsers);
    if (socket && currentRoomID) {
        socket.emit('request-room-users', { roomID: currentRoomID });
    }

    updateInputsState();
    updateThemeColor();
}

// Show or hide admin-only UI elements based on current admin status
function updateAdminUI() {
    // Invite button (reveals room link + password) — visible to all members
    if (inviteBtn) inviteBtn.style.display = '';
    // Only the admin should see the password in the sharing overlay
    if (!amIAdmin && sharePasswordArea) {
        sharePasswordArea.style.display = 'none';
    }
}

function showNicknameModal() {
    [homeView, chatView, createRoomModal, passwordModal, roomNotFoundModal].forEach(v => { if (v) v.classList.remove('active'); });
    if (nicknameModal) nicknameModal.classList.add('active');

    // Only start the scan if we are not already on the profile setup step
    const alreadyOnSetup = profileSetupSection && !profileSetupSection.classList.contains('hidden');
    if (!alreadyOnSetup) {
        // Show scanner, hide profile form
        if (faceScanSection) faceScanSection.classList.remove('hidden');
        if (profileSetupSection) profileSetupSection.classList.add('hidden');

        // Set initial status
        if (faceStatus) {
            faceStatus.className = 'face-status';
            faceStatus.innerHTML = '<i class="fas fa-camera"></i> Align face in camera frame...';
        }
        if (faceDetail) faceDetail.textContent = 'Blink/head movement slowly';

        // Load saved profile pic
        loadSavedProfile();
        updateInputsState();
        updateThemeColor();

        // Start face scan scanner instantly
        startFaceScanFlow(false);
    } else {
        updateInputsState();
        updateThemeColor();
    }
}

function sendMessage() {
    if (!messageInput || !currentRoomID || !socket) return;
    const text = messageInput.value.trim();
    if (!text) return;

    // Clear input field immediately to prevent rapid double-sending
    messageInput.value = '';
    messageInput.style.height = '38px';
    messageInput.style.overflowY = 'hidden';

    // Stop typing indicator instantly upon sending
    clearTimeout(typingTimeout);
    isCurrentlyTyping = false;
    socket.emit('stop-typing', { roomID: currentRoomID });

    // Generate deterministic unique clientMsgId for 0ms latency
    const clientMsgId = 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);

    // Consume V2T flag (set by VoiceToTextEngine.send() just before calling sendMessage)
    const isV2T = !!window._nextMsgIsV2T;
    window._nextMsgIsV2T = false;

    // Optimistic UI: render message instantly without waiting for server echo
    const optimisticData = {
        msgId: clientMsgId,
        messageId: clientMsgId,
        id: socket.id,
        nickname: myNickname || 'Me',
        message: text,
        profilePic: myProfilePic || null,
        replyTo: replyingTo || null,
        isV2T: isV2T
    };
    appendMessage(optimisticData, true);
    setTimeout(() => saveMsgToHistory(optimisticData), 0);
    markOptimisticMsg(clientMsgId);

    socket.emit('send-message', {
        msgId: clientMsgId,
        messageId: clientMsgId,
        roomID: currentRoomID,
        nickname: myNickname || 'Anonymous',
        profilePic: myProfilePic || null,
        message: text,
        replyTo: replyingTo || null,
        isV2T: isV2T
    });

    if (sendBtn) {
        sendBtn.classList.remove('btn-send-pop');
        void sendBtn.offsetWidth; // Force reflow
        sendBtn.classList.add('btn-send-pop');
        sendBtn.addEventListener('animationend', () => sendBtn.classList.remove('btn-send-pop'), { once: true });
    }

    if (messagesContainer) messagesContainer.scrollTop = messagesContainer.scrollHeight;
    clearReply();

    const isEmojiOpen = emojiPicker && !emojiPicker.classList.contains('hidden');
    if (emojiPicker) emojiPicker.classList.add('hidden');
    if (aiRepliesBar) aiRepliesBar.classList.add('hidden');
    if (!isEmojiOpen) {
        setTimeout(() => {
            if (messageInput && !messageInput.disabled) messageInput.focus();
        }, 0);
    }
}

// Socket Events
if (socket) {
    socket.on('receive-message', (data) => {
        hideTyping();
        const mId = data.msgId || data.messageId;

        // Skip own messages if already rendered optimistically
        if ((mId && isOptimisticMsg(mId)) || (data.id === socket.id && mId && messagesContainer && messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(mId)}"]`))) {
            if (msgSound) SoundManager.play(msgSound);
            return;
        }

        appendMessage(data, data.id === socket.id);
        setTimeout(() => saveMsgToHistory(data), 0);
        if (msgSound) SoundManager.play(msgSound);

        // Auto-refresh smart replies in real time if suggestions bar is currently open
        if (aiRepliesBar && !aiRepliesBar.classList.contains('hidden') && typeof refreshAISuggestions === 'function') {
            refreshAISuggestions();
        }
    });

    // Room history — restore messages on join / reconnect with deduplication
    socket.on('room-history', (data) => {
        if (!data || !Array.isArray(data.messages) || !messagesContainer) return;
        data.messages.forEach(msg => {
            const isMine = msg.senderId === socket.id || msg.id === socket.id ||
                (msg.nickname && myNickname && msg.nickname.trim().toLowerCase() === myNickname.trim().toLowerCase());
            appendMessage(msg, isMine);
        });
        scrollToBottom(false);
    });

    // Real-time reaction update
    socket.on('reaction-toggled', ({ msgId, emoji, socketId, nickname, profilePic, previousEmoji, action }) => {
        if (socket && socketId === socket.id) return; // sender already applied optimistically
        applyReactionLocally(msgId, emoji, socketId, nickname, profilePic, previousEmoji, action || 'add');
    });

    socket.on('system-message', (data) => {
        appendSystemMessage(data.message);
    });

    socket.on('ip-info', (data) => {
        serverIP = data.ip;
        serverPort = data.port;
    });

    socket.on('user-typing', (data) => {
        showTyping(data.nickname, data.profilePic);
    });

    socket.on('user-stop-typing', () => {
        hideTyping();
    });

    socket.on('user-voice-recording', (data) => {
        showTyping(data.nickname, data.profilePic, 'voice');
    });

    socket.on('user-voice-stop-recording', () => {
        hideTyping();
    });

    // Real-time Poll Voting Sync
    socket.on('poll-voted', ({ msgId, optionIndex, userId, nickname }) => {
        const poll = _pollData[msgId];
        if (!poll) return;

        if (!poll.voters) poll.voters = {};
        if (!poll.options[optionIndex]) return;

        const currentVotes = poll.voters[userId] || [];
        if (poll.allowMultiple) {
            if (currentVotes.includes(optionIndex)) {
                // Toggle off
                poll.voters[userId] = currentVotes.filter(i => i !== optionIndex);
                if (poll.options[optionIndex].votes) {
                    poll.options[optionIndex].votes = poll.options[optionIndex].votes.filter(id => id !== userId);
                }
            } else {
                // Toggle on
                poll.voters[userId] = [...currentVotes, optionIndex];
                if (!poll.options[optionIndex].votes) poll.options[optionIndex].votes = [];
                if (!poll.options[optionIndex].votes.includes(userId)) {
                    poll.options[optionIndex].votes.push(userId);
                }
            }
        } else {
            // Single choice
            if (currentVotes.length > 0) {
                const prevIdx = currentVotes[0];
                if (poll.options[prevIdx] && poll.options[prevIdx].votes) {
                    poll.options[prevIdx].votes = poll.options[prevIdx].votes.filter(id => id !== userId);
                }
            }
            if (currentVotes.includes(optionIndex)) {
                poll.voters[userId] = [];
            } else {
                poll.voters[userId] = [optionIndex];
                if (!poll.options[optionIndex].votes) poll.options[optionIndex].votes = [];
                if (!poll.options[optionIndex].votes.includes(userId)) {
                    poll.options[optionIndex].votes.push(userId);
                }
            }
        }

        // Re-render poll card in message bubble
        const el = document.getElementById(`poll-msg-${msgId}`);
        if (el) {
            const timeSpan = el.querySelector('.bubble-timestamp');
            const timeHTML = timeSpan ? timeSpan.outerHTML : '';
            el.innerHTML = _renderPollCardHTML(msgId, poll, false) + timeHTML;
        }
    });

    socket.on('room-users', (usersList) => {
        currentRoomUsersCount = usersList.length;
        updateMembersList(usersList);
        // Re-render reactions on all messages when user count changes
        Object.keys(msgReactions).forEach(msgId => {
            renderReactions(msgId);
        });
    });

    // Server tells this socket directly that it is the admin
    socket.on('you-are-admin', ({ password }) => {
        amIAdmin = true;
        if (password) currentRoomPassword = password;
        updateAdminUI();
    });

    socket.on('kicked', () => {
        alert('You have been removed from the chat by the admin.');
        window.location.href = '/';
    });

    // profile-data is no longer used for auto-fill (localStorage handles that).
    // Kept here as a no-op so the server event doesn't cause unhandled warnings.
    socket.on('profile-data', () => {});

    // Profile saved to MongoDB Atlas (logging only)
    socket.on('profile-saved', (saved) => {
        console.log('Profile saved to database:', saved && saved.nickname);
    });

    // Room ID verification during host creation
    socket.on('room-id-available-checked', ({ roomID, available }) => {
        if (_createRoomFallbackTimer) { clearTimeout(_createRoomFallbackTimer); _createRoomFallbackTimer = null; }
        if (available) {
            if (createRoomError) createRoomError.style.display = 'none';
            if (createRoomModal) createRoomModal.classList.remove('active');
            
            currentRoomID = roomID;
            currentRoomPassword = createRoomPasswordInput.value.trim() || null;
            
            window.history.pushState({}, '', `/chat/${currentRoomID}`);
            showPhoneModal(showNicknameModal);
        } else {
            if (createRoomError) {
                createRoomError.textContent = 'Room ID is already in use. Please try another one.';
                createRoomError.style.display = 'block';
            }
        }
    });

    // Room presence and password requirement verification
    socket.on('room-checked', ({ roomID, exists, hasPassword }) => {
        if (_joinRoomFallbackTimer) { clearTimeout(_joinRoomFallbackTimer); _joinRoomFallbackTimer = null; }
        hideConnectingOverlay();
        if (!exists) {
            if (roomNotFoundModal) roomNotFoundModal.classList.add('active');
            updateInputsState();
            updateThemeColor();
        } else {
            currentRoomID = roomID;
            if (hasPassword) {
                if (joinRoomPasswordInput) joinRoomPasswordInput.value = '';
                if (joinPasswordError) joinPasswordError.style.display = 'none';
                if (passwordModal) passwordModal.classList.add('active');
                updateInputsState();
                updateThemeColor();
            } else {
                currentRoomPassword = null;
                window.history.pushState({}, '', `/chat/${currentRoomID}`);
                showPhoneModal(showNicknameModal);
            }
        }
    });

    // Password verification feedback
    socket.on('password-verified', ({ roomID, success }) => {
        if (success) {
            if (joinPasswordError) joinPasswordError.style.display = 'none';
            if (passwordModal) passwordModal.classList.remove('active');
            currentRoomPassword = joinRoomPasswordInput.value.trim();
            
            window.history.pushState({}, '', `/chat/${roomID}`);
            showPhoneModal(showNicknameModal);
        } else {
            if (joinPasswordError) {
                joinPasswordError.textContent = 'Incorrect password. Please try again.';
                joinPasswordError.style.display = 'block';
            }
        }
    });

    // Fallback error during actual join-room trigger
    socket.on('join-failed', ({ reason }) => {
        if (reason === 'invalid-password') {
            alert('Session expired or incorrect password. Please re-enter.');
            window.location.href = '/';
        }
    });
}

let _typingHideTimer = null;
let _currentTypingMode = null; // track mode to avoid re-rendering and animation reset

let _currentTypingUser = null;

function showTyping(name, profilePic, mode) {
    const indicator = document.getElementById('typing-indicator');
    const avatarEl   = document.getElementById('typing-avatar');
    const bubbleEl   = indicator ? indicator.querySelector('.typing-bubble') : null;
    if (!indicator || !bubbleEl) return;

    const cleanName = name || 'Someone';
    const currentMode = mode || 'text';

    // Only re-render bubble HTML if mode or user changed — preserves smooth continuous dot animation
    if (_currentTypingMode !== currentMode || _currentTypingUser !== cleanName) {
        _currentTypingMode = currentMode;
        _currentTypingUser = cleanName;

        // Render avatar
        if (avatarEl) {
            avatarEl.innerHTML = '';
            if (profilePic) {
                const img = document.createElement('img');
                img.src = profilePic;
                img.alt = cleanName;
                img.loading = 'lazy';
                img.decoding = 'async';
                avatarEl.appendChild(img);
                avatarEl.style.background = 'transparent';
            } else {
                const initial = cleanName ? cleanName.charAt(0).toUpperCase() : '?';
                avatarEl.textContent = initial;
                avatarEl.style.background = getNicknameColor(cleanName);
            }
        }

        if (currentMode === 'voice') {
            bubbleEl.className = 'typing-bubble wa-typing-bubble wa-voice-mode';
            bubbleEl.innerHTML = `
                <i class="fas fa-microphone wa-mic-icon"></i>
                <div class="wa-typing-label">
                    <span class="wa-typing-name">${escapeHtml(cleanName)}</span>
                </div>
                <div class="wa-audio-bars">
                    <span></span><span></span><span></span><span></span>
                </div>
            `;
            if (onlineStatus) {
                onlineStatus.innerHTML = `<span class="wa-header-status wa-header-voice"><i class="fas fa-microphone"></i> ${escapeHtml(cleanName)} is recording...</span>`;
            }
        } else {
            bubbleEl.className = 'typing-bubble wa-typing-bubble';
            bubbleEl.innerHTML = `
                <div class="wa-typing-label">
                    <span class="wa-typing-name">${escapeHtml(cleanName)}</span>
                </div>
                <div class="wa-typing-dots">
                    <span></span><span></span><span></span>
                </div>
            `;
            if (onlineStatus) {
                onlineStatus.innerHTML = `<span class="wa-header-status wa-header-typing">${escapeHtml(cleanName)} is typing...</span>`;
            }
        }
    }

    const container = document.getElementById('messages-container');
    if (container && indicator) {
        if (indicator.parentNode !== container || indicator.nextSibling) {
            container.appendChild(indicator);
        }
    }

    indicator.classList.add('visible');
    if (container) scrollToBottom();

    // Auto-hide safety timeout — 3000ms ensures continuous typing remains steady and never flickers
    if (_typingHideTimer) clearTimeout(_typingHideTimer);
    if (currentMode !== 'voice') {
        _typingHideTimer = setTimeout(hideTyping, 3000);
    }
}

function hideTyping() {
    if (_typingHideTimer) { clearTimeout(_typingHideTimer); _typingHideTimer = null; }
    _currentTypingMode = null;
    _currentTypingUser = null;
    const indicator = document.getElementById('typing-indicator');
    if (indicator) indicator.classList.remove('visible');
    if (onlineStatus) {
        onlineStatus.innerHTML = currentRoomUsersCount > 0 ? `${currentRoomUsersCount} online` : 'Online';
    }
}

// Detect if a string is a single emoji (no other text)
function isSingleEmoji(str) {
    if (!str) return false;
    const trimmed = str.trim();
    // Use Intl segmenter if available (modern browsers)
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
        const segments = [...seg.segment(trimmed)];
        if (segments.length !== 1) return false;
        const cp = trimmed.codePointAt(0);
        // Must be in emoji range
        return (
            (cp >= 0x1F600 && cp <= 0x1F64F) || // emoticons
            (cp >= 0x1F300 && cp <= 0x1F5FF) || // symbols & pictographs
            (cp >= 0x1F680 && cp <= 0x1F6FF) || // transport
            (cp >= 0x1F700 && cp <= 0x1F77F) || // alchemical
            (cp >= 0x1F780 && cp <= 0x1F7FF) || // geometric
            (cp >= 0x1F800 && cp <= 0x1F8FF) || // supp arrows
            (cp >= 0x1F900 && cp <= 0x1F9FF) || // supp symbols
            (cp >= 0x1FA00 && cp <= 0x1FA6F) || // chess
            (cp >= 0x1FA70 && cp <= 0x1FAFF) || // symbols extended
            (cp >= 0x2600  && cp <= 0x26FF)  || // misc symbols
            (cp >= 0x2700  && cp <= 0x27BF)  || // dingbats
            (cp >= 0xFE00  && cp <= 0xFE0F)  || // variation selectors
            cp === 0x200D                        // ZWJ
        );
    }
    // Fallback regex for older browsers
    const emojiRegex = /^(\p{Emoji_Presentation}|\p{Extended_Pictographic})(\uFE0F|\u20D0-\u20FF|\uFE0E|\uFE0F)*$/u;
    return emojiRegex.test(trimmed);
}

function appendMessage(data, isSentByMe) {
    if (!messagesContainer) return;

    // Strict DOM deduplication: Never append the same message ID twice
    const effectiveMsgId = data.msgId || data.messageId || ('msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    data.msgId = effectiveMsgId;
    data.messageId = effectiveMsgId;

    if (messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(effectiveMsgId)}"]`)) {
        return;
    }

    // Log chat history for AI Smart Reply context
    chatHistory.push({
        nickname: data.nickname || 'Anonymous',
        message: data.message || '',
        isSentByMe: isSentByMe
    });
    if (chatHistory.length > 20) chatHistory.shift();

    const msgDiv = document.createElement('div');
    msgDiv.classList.add('message');
    if (isSentByMe) msgDiv.classList.add('sent');
    else msgDiv.classList.add('received');
    msgDiv.dataset.msgId = effectiveMsgId;

    const color = isSentByMe ? 'var(--text-muted)' : getNicknameColor(data.nickname);
    const avatar = isSentByMe ? '' : getAvatar(data.nickname, data.profilePic);
    const timeStr = new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});

    let contentEl;

    if (data.audio) {
        const bubbleId = 'vb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5);
        _voiceData[bubbleId] = data.audio;
        const durLabel = data.audioDuration ? formatSeconds(data.audioDuration) : '0:00';

        const bubble = document.createElement('div');
        bubble.className = 'voice-bubble';
        bubble.id = bubbleId;

        const playBtn = document.createElement('button');
        playBtn.className = 'voice-bubble-play';
        playBtn.innerHTML = '<i class="fas fa-play"></i>';
        
        // Prevent focus stealing
        playBtn.addEventListener('mousedown', (e) => e.preventDefault());
        playBtn.addEventListener('click', () => toggleVoiceBubble(bubbleId));

        const progressWrap = document.createElement('div');
        progressWrap.className = 'voice-bubble-progress';
        progressWrap.id = 'waveform-container-' + bubbleId;
        
        // Prevent focus stealing
        progressWrap.addEventListener('mousedown', (e) => e.preventDefault());
        progressWrap.addEventListener('click', (e) => seekVoiceBubble(e, bubbleId));

        const barCount = 28;
        for (let i = 0; i < barCount; i++) {
            const bar = document.createElement('div');
            bar.className = 'waveform-bar';
            let hash = 0;
            const str = bubbleId + i;
            for (let j = 0; j < str.length; j++) hash = str.charCodeAt(j) + ((hash << 5) - hash);
            const heightPercent = 15 + (Math.abs(hash) % 76);
            bar.style.height = heightPercent + '%';
            progressWrap.appendChild(bar);
        }

        const durSpan = document.createElement('span');
        durSpan.className = 'voice-bubble-duration';
        durSpan.id = 'dur-' + bubbleId;
        durSpan.textContent = durLabel;

        bubble.appendChild(playBtn);
        bubble.appendChild(progressWrap);
        bubble.appendChild(durSpan);

        const timeSpan = document.createElement('span');
        timeSpan.className = 'bubble-timestamp';
        timeSpan.appendChild(document.createTextNode(timeStr));
        bubble.appendChild(timeSpan);
        contentEl = bubble;

    } else if (data.image) {
        const bubble = document.createElement('div');
        bubble.className = 'bubble bubble-image';
        const img = document.createElement('img');
        img.src = data.image;
        img.alt = 'Sent image';
        img.className = 'message-image';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('click', () => openLightbox(data.image));

        // Auto-focus and scroll to new image as soon as image loads/renders
        const onImageReady = () => {
            focusNewMessage(msgDiv, isSentByMe);
        };
        img.addEventListener('load', onImageReady);
        if (img.complete) {
            onImageReady();
        } else if (img.decode) {
            img.decode().then(onImageReady).catch(() => {});
        }

        bubble.appendChild(img);

        const timeSpan = document.createElement('span');
        timeSpan.className = 'bubble-timestamp';
        timeSpan.appendChild(document.createTextNode(timeStr));
        bubble.appendChild(timeSpan);
        contentEl = bubble;

    } else if (data.file) {
        const f = data.file;
        const bubble = document.createElement('div');
        bubble.className = 'bubble bubble-file';
        const isAudioFile = (f.type && f.type.startsWith('audio/')) || /\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(f.name || '');
        const isPdfFile = (f.type === 'application/pdf') || /\.pdf$/i.test(f.name || '');
        const icon = _getFileIcon(f.type || '', f.name || '');
        // Resolve the file href — prefer server URL, fall back to base64 data (legacy)
        const fileHref = f.url || f.data || '#';
        // Upload progress markup (shown only when f.uploading === true)
        const uploadingMarkup = f.uploading ? `
            <div class="file-uploading-label" style="font-size:0.72rem;color:var(--primary);margin-top:4px;display:flex;align-items:center;gap:5px;">
                <i class="fas fa-spinner fa-spin" style="font-size:0.7rem;"></i> Uploading… <span class="file-upload-pct">0%</span>
            </div>
            <div class="file-upload-progress-wrap" style="height:3px;background:rgba(0,0,0,0.1);border-radius:4px;margin-top:4px;overflow:hidden;">
                <div class="file-upload-progress-bar" style="height:100%;width:0%;background:var(--primary);border-radius:4px;transition:width 0.2s;"></div>
            </div>` : '';

        if (isAudioFile) {
            bubble.innerHTML = `
                <div class="file-attach-card audio-attach-card" style="min-width:220px;">
                    <div class="file-attach-icon audio-icon-box"><i class="fas fa-music"></i></div>
                    <div class="file-attach-info" style="width:100%;">
                        <div class="file-attach-name">${escapeHtml(f.name || 'Audio')}</div>
                        <div class="file-attach-size">${_formatFileSize(f.size || 0)}</div>
                        <audio controls ${fileHref !== '#' ? `src="${fileHref}"` : ''} ${f.uploading ? `data-fileurl="1"` : ''} preload="metadata" style="width:100%;height:32px;margin-top:6px;border-radius:16px;outline:none;"></audio>
                        ${uploadingMarkup}
                    </div>
                    <a class="file-attach-dl" href="${fileHref}" ${f.uploading ? `data-fileurl="1"` : ''} download="${escapeHtml(f.name || 'audio')}" title="Download">
                        <i class="fas fa-arrow-down"></i>
                    </a>
                </div>`;
        } else if (isPdfFile) {
            bubble.innerHTML = `
                <div class="file-attach-card pdf-attach-card">
                    <div class="file-attach-icon pdf-icon-box"><i class="fas fa-file-pdf"></i></div>
                    <div class="file-attach-info">
                        <div class="file-attach-name">${escapeHtml(f.name || 'Document.pdf')}</div>
                        <div class="file-attach-size">${_formatFileSize(f.size || 0)}</div>
                        ${!f.uploading ? `<a class="pdf-preview-link" href="${fileHref}" target="_blank" rel="noopener noreferrer" ${f.uploading ? `data-fileurl="1"` : ''} style="font-size:0.75rem;color:var(--primary);display:inline-flex;align-items:center;gap:4px;margin-top:4px;text-decoration:none;font-weight:600;">
                            <i class="fas fa-eye"></i> Open PDF
                        </a>` : ''}
                        ${uploadingMarkup}
                    </div>
                    <a class="file-attach-dl" href="${fileHref}" ${f.uploading ? `data-fileurl="1"` : ''} download="${escapeHtml(f.name || 'document.pdf')}" title="Download">
                        <i class="fas fa-arrow-down"></i>
                    </a>
                </div>`;
        } else {
            bubble.innerHTML = `
                <div class="file-attach-card">
                    <div class="file-attach-icon"><i class="fas ${icon}"></i></div>
                    <div class="file-attach-info">
                        <div class="file-attach-name">${escapeHtml(f.name || 'file')}</div>
                        <div class="file-attach-size">${_formatFileSize(f.size || 0)}</div>
                        ${uploadingMarkup}
                    </div>
                    <a class="file-attach-dl" href="${fileHref}" ${f.uploading ? `data-fileurl="1"` : ''} download="${escapeHtml(f.name || 'file')}" title="Download">
                        <i class="fas fa-arrow-down"></i>
                    </a>
                </div>`;
        }
        const timeSpan = document.createElement('span');
        timeSpan.className = 'bubble-timestamp';
        timeSpan.appendChild(document.createTextNode(timeStr));
        bubble.appendChild(timeSpan);
        contentEl = bubble;

    } else if (data.poll) {
        const p = data.poll;
        const msgId = data.msgId || ('poll_' + Math.random().toString(36).substring(2, 9));
        _pollData[msgId] = {
            question: p.question,
            options: p.options || [],
            allowMultiple: !!p.allowMultiple,
            voters: p.voters || {}
        };

        const bubble = document.createElement('div');
        bubble.className = 'bubble bubble-poll';
        bubble.id = `poll-msg-${msgId}`;
        bubble.innerHTML = _renderPollCardHTML(msgId, _pollData[msgId], isSentByMe);

        const timeSpan = document.createElement('span');
        timeSpan.className = 'bubble-timestamp';
        timeSpan.appendChild(document.createTextNode(timeStr));
        bubble.appendChild(timeSpan);
        contentEl = bubble;

    } else if (data.location) {
        const loc = data.location;
        const bubble = document.createElement('div');
        bubble.className = 'bubble bubble-location';
        const mapsUrl = `https://www.google.com/maps?q=${loc.lat},${loc.lng}`;
        bubble.innerHTML = `
            <a class="location-card" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">
                <div class="location-icon-box"><i class="fas fa-location-dot"></i></div>
                <div class="location-info">
                    <div class="location-title">Live Location</div>
                    <div class="location-sub">View on Google Maps &rarr;</div>
                </div>
            </a>`;
        const timeSpan = document.createElement('span');
        timeSpan.className = 'bubble-timestamp';
        timeSpan.appendChild(document.createTextNode(timeStr));
        bubble.appendChild(timeSpan);
        contentEl = bubble;

    } else {
        const bubble = document.createElement('div');
        const singleEmoji = isSingleEmoji(data.message);

        // ── Reply quote block ──
        if (data.replyTo) {
            const quote = document.createElement('div');
            quote.className = 'reply-quote';
            const qName = document.createElement('div');
            qName.className = 'reply-quote-name';
            qName.textContent = data.replyTo.nickname;
            const qText = document.createElement('div');
            qText.className = 'reply-quote-text';
            qText.textContent = data.replyTo.preview;
            quote.appendChild(qName);
            quote.appendChild(qText);
            // Click to scroll to original
            quote.addEventListener('click', () => scrollToMessage(data.replyTo.msgId));
            bubble.appendChild(quote);
        }

        if (singleEmoji) {
            bubble.className = 'bubble big-emoji';
            const textSpan = document.createElement('span');
            textSpan.className = 'bubble-text big-emoji-text';
            textSpan.textContent = data.message;
            bubble.appendChild(textSpan);
            const timeSpan = document.createElement('span');
            timeSpan.className = 'bubble-timestamp big-emoji-timestamp';
            timeSpan.appendChild(document.createTextNode(timeStr));
            bubble.appendChild(timeSpan);
        } else {
            bubble.className = 'bubble';
            const textSpan = document.createElement('span');
            textSpan.className = 'bubble-text';
            textSpan.textContent = data.message;
            bubble.appendChild(textSpan);
            const timeSpan = document.createElement('span');
            timeSpan.className = 'bubble-timestamp';
            timeSpan.appendChild(document.createTextNode(timeStr));
            bubble.appendChild(timeSpan);
        }
        contentEl = bubble;

        // ── V2T Speaker button: shown on received voice-to-text messages ──
        if (data.isV2T && !isSentByMe && data.message && data.message.trim()) {
            const ttsBtn = document.createElement('button');
            ttsBtn.className = 'v2t-tts-btn';
            ttsBtn.title = 'Listen to this message';
            ttsBtn.innerHTML = '<i class="fas fa-volume-low"></i>';
            ttsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (!window.speechSynthesis) return;
                // Stop any currently speaking
                window.speechSynthesis.cancel();
                const utt = new SpeechSynthesisUtterance(data.message.trim());
                utt.lang = navigator.language || 'en-US';
                utt.rate = 1;
                utt.pitch = 1;
                // Visual feedback: pulse while speaking
                ttsBtn.classList.add('v2t-tts-speaking');
                ttsBtn.innerHTML = '<i class="fas fa-volume-high"></i>';
                utt.onend = () => {
                    ttsBtn.classList.remove('v2t-tts-speaking');
                    ttsBtn.innerHTML = '<i class="fas fa-volume-low"></i>';
                };
                utt.onerror = () => {
                    ttsBtn.classList.remove('v2t-tts-speaking');
                    ttsBtn.innerHTML = '<i class="fas fa-volume-low"></i>';
                };
                window.speechSynthesis.speak(utt);
            });
            bubble.appendChild(ttsBtn);
        }
    }

    // Build message DOM
    const bubbleWrapper = document.createElement('div');
    bubbleWrapper.className = 'bubble-wrapper';

    // Bubble container: holds the bubble + action bar (reply/react), guaranteeing action bar
    // is always vertically centered against the message bubble itself, even when reactions exist
    const bubbleContainer = document.createElement('div');
    bubbleContainer.className = 'bubble-container';
    bubbleContainer.appendChild(contentEl);
    bubbleWrapper.appendChild(bubbleContainer);

    if (!isSentByMe) {
        const infoDiv = document.createElement('div');
        infoDiv.className = 'message-info';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'sender-name';
        nameSpan.style.color = color;
        nameSpan.textContent = data.nickname;
        infoDiv.appendChild(nameSpan);
        msgDiv.appendChild(infoDiv);
    }

    const contentDiv = document.createElement('div');
    contentDiv.className = 'message-content';
    if (avatar) contentDiv.innerHTML = avatar;
    contentDiv.appendChild(bubbleWrapper);
    msgDiv.appendChild(contentDiv);

    // ── Reaction row (populated later) ──
    const reactionRow = document.createElement('div');
    reactionRow.className = 'reaction-row';
    reactionRow.id = 'reactions-' + effectiveMsgId;
    bubbleWrapper.appendChild(reactionRow);

    // ── Action bar (react + reply) ──
    const actionBar = document.createElement('div');
    actionBar.className = 'msg-action-bar';

    // Quick react popup (WhatsApp-style: 6 emojis + plus icon)
    const quickMenu = document.createElement('div');
    quickMenu.className = 'quick-react-menu';
    const QUICK_EMOJIS = ['👍','❤️','😂','😮','😢','🙏'];
    QUICK_EMOJIS.forEach(em => {
        const btn = document.createElement('button');
        btn.className = 'quick-react-btn';
        btn.textContent = em;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            quickMenu.classList.remove('visible');
            msgDiv.classList.remove('action-visible');
            triggerReactionOnMsg(effectiveMsgId, em);
        });
        quickMenu.appendChild(btn);
    });
    
    // Plus button to open full emoji panel
    const plusBtn = document.createElement('button');
    plusBtn.className = 'quick-react-btn plus-btn';
    plusBtn.textContent = '+';
    plusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        quickMenu.classList.remove('visible');
        msgDiv.classList.remove('action-visible');
        showEmojiBottomSheet(effectiveMsgId);
    });
    quickMenu.appendChild(plusBtn);
    
    bubbleContainer.appendChild(quickMenu);

    // React button
    const reactBtn = document.createElement('button');
    reactBtn.className = 'msg-action-btn';
    reactBtn.title = 'React';
    reactBtn.innerHTML = '<i class="far fa-smile"></i>';
    reactBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = quickMenu.classList.contains('visible');
        // Close any open quick menus and bottom sheets first
        document.querySelectorAll('.quick-react-menu.visible').forEach(m => m.classList.remove('visible'));
        document.querySelectorAll('.emoji-bottom-sheet-overlay').forEach(m => m.remove());
        if (!isOpen) quickMenu.classList.add('visible');
    });

    // Reply button
    const replyBtn = document.createElement('button');
    replyBtn.className = 'msg-action-btn';
    replyBtn.title = 'Reply';
    replyBtn.innerHTML = '<i class="fas fa-reply"></i>';
    replyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        msgDiv.classList.remove('action-visible');
        const preview = data.audio ? '🎤 Voice message'
                      : data.image ? '🖼️ Image'
                      : data.file ? `📁 ${(data.file.name || 'File')}`
                      : data.poll ? `📊 Poll: ${(data.poll.question || '')}`
                      : data.location ? '📍 Live Location'
                      : (data.message || '').slice(0, 80);
        setReply({ msgId: effectiveMsgId, nickname: data.nickname || 'You', preview });
    });

        // Download button next to photo in action bar
        if (data.image) {
            const barDlBtn = document.createElement('button');
            barDlBtn.className = 'msg-action-btn photo-action-dl-btn';
            barDlBtn.title = 'Download Photo / PDF';
            barDlBtn.innerHTML = '<i class="fas fa-download"></i>';
            barDlBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const activeMenu = document.getElementById('active-photo-dl-menu');
                if (activeMenu) {
                    closePhotoDownloadMenu();
                } else {
                    document.querySelectorAll('.quick-react-menu.visible').forEach(m => m.classList.remove('visible'));
                    openPhotoDownloadMenu(barDlBtn, data.image);
                }
            });
            actionBar.appendChild(barDlBtn);
        }

        // Translate button (for text messages)
        if (data.message && data.message.trim() && !isSingleEmoji(data.message)) {
            const transBtn = document.createElement('button');
            transBtn.className = 'msg-action-btn msg-translate-btn';
            transBtn.title = 'Translate Message';
            transBtn.innerHTML = '<i class="fas fa-language"></i>';
            transBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                msgDiv.classList.remove('action-visible');
                translateMessage(effectiveMsgId, data.message);
            });
            actionBar.appendChild(transBtn);
        }

        actionBar.appendChild(replyBtn);
        actionBar.appendChild(reactBtn);
        bubbleContainer.appendChild(actionBar);

    // ── Long-press for mobile (movement-guarded & won't collapse on finger release) ──
    if (data.msgId) {
        let lpTimer = null;
        let lpStartX = 0, lpStartY = 0;
        const startLP = (e) => {
            if (e.touches && e.touches.length === 1) {
                lpStartX = e.touches[0].clientX;
                lpStartY = e.touches[0].clientY;
            }
            if (lpTimer) clearTimeout(lpTimer);
            lpTimer = setTimeout(() => {
                window._suppressActionCloseUntil = Date.now() + 650;
                document.querySelectorAll('.message.action-visible').forEach(m => m.classList.remove('action-visible'));
                msgDiv.classList.add('action-visible');
            }, 460);
        };
        const moveLP = (e) => {
            if (!lpTimer || !e.touches || e.touches.length !== 1) return;
            const dx = Math.abs(e.touches[0].clientX - lpStartX);
            const dy = Math.abs(e.touches[0].clientY - lpStartY);
            if (dx > 10 || dy > 10) {
                clearTimeout(lpTimer);
                lpTimer = null;
            }
        };
        const cancelLP = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
        msgDiv.addEventListener('touchstart', startLP, { passive: true });
        msgDiv.addEventListener('touchend', cancelLP, { passive: true });
        msgDiv.addEventListener('touchcancel', cancelLP, { passive: true });
        msgDiv.addEventListener('touchmove', moveLP, { passive: true });
    }

    // (Global menu closing listener handled in setupEventListeners)

    // Add msg-new class: triggers opacity fade + will-change only on this new bubble
    msgDiv.classList.add('msg-new');

    const typingIndicatorEl = document.getElementById('typing-indicator');
    if (typingIndicatorEl && typingIndicatorEl.parentNode === messagesContainer) {
        messagesContainer.insertBefore(msgDiv, typingIndicatorEl);
    } else {
        messagesContainer.appendChild(msgDiv);
    }

    // Scroll to bottom immediately & focus new message
    focusNewMessage(msgDiv, isSentByMe);

    // Clean up will-change after animation ends to free GPU layers
    msgDiv.addEventListener('animationend', () => {
        msgDiv.classList.remove('msg-new');
    }, { once: true });
}

// ── EMOJI PICKER CATEGORIES ──
const EMOJI_KEYBOARD_CATEGORIES = [
    {
        id: 'frequent',
        name: 'FREQUENTLY USED',
        iconClass: 'far fa-clock',
        emojis: ['❤️', '😍', '👍', '😂', '🔥', '👏', '🙏', '🥺', '😊', '🥰', '😘', '😮', '😢', '🙌', '🎉', '🌟']
    },
    {
        id: 'smileys',
        name: 'SMILEYS & PEOPLE',
        iconClass: 'far fa-smile',
        emojis: [
            '😀','😃','😄','😁','😆','😅','😂','🤣','😊','😇','🙂','🙃','😉','😌','😍','🥰','😘','😗','😙','😚','😋','😛','😝','😜','🤪','🤨','🧐','🤓','😎','🥸','🤩','🥳','😏','😒','😞','😔','😟','😕','🙁','☹️','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤬','🤯','😳','🥵','🥶','😱','😨','😰','😥','😓','🤗','🤔','🫣','🤭','🤫','🤥','😶','😐','😑','😬','🫠','🙄','😯','😦','😧','😮','😲','🥱','😴','🤤','😪','😵','😵‍💫','🤐','🥴','🤢','🤮','🤧','😷','🤒','🤕',
            '👍','👎','👊','✊','🤛','🤜','🤞','✌️','🤟','🤘','👌','👈','👉','👆','👇','☝️','✋','🤚','🖐️','🖖','👋','🤙','💪','🦾','🖕','✍️','🙏','🤝','👏','🙌','👐','🤲','💅','🤳'
        ]
    },
    {
        id: 'animals',
        name: 'ANIMALS & NATURE',
        iconClass: 'fas fa-paw',
        emojis: [
            '🐶','🐱','🐭','🐹','🐰','🦊','🐻','🐼','🐨','🐯','🦁','🐮','🐷','🐽','🐸','🐵','🙈','🙉','🙊','🐒','🐔','🐧','🐦','🐤','🐣','🐥','🦆','🦢','🦉','🦚','🦜','🐺','🐗','🐴','🦄','🐝','🪱','🐛','🦋','🐌','🐞','🐜','🕷️','🕸️','🦂','🐢','🐍','🦎','🐙','🦑','🦞','🦀','🐡','🐠','🐟','🐬','🐳','🐋','🦈','🐊','🐅','🐆','🦓','🦍','🦧','🐘','🦛','🦏','🐪','🐫','🦒','🦘','🦬','🐃','🐂','🐄','🐎','🐖','🐑','🐐','🦌','🐕','🐩','🐈','🐇','🦡','🦫','🦦','🦥','🌲','🌳','🌴','🌵','🌱','🌿','☘️','🍀','🍁','🍂','🍃','🌸','🌹','🌺','🌻','🌼','🌷'
        ]
    },
    {
        id: 'food',
        name: 'FOOD & DRINK',
        iconClass: 'fas fa-hamburger',
        emojis: [
            '🍏','🍎','🍐','🍊','🍋','🍌','🍉','🍇','🍓','🍒','🍑','🥭','🍍','🥥','🥝','🍅','🍆','🥑','🥦','🥬','🥒','🌶️','🫑','🌽','🥕','🫒','🧄','🧅','🍄','🥜','🌰','🍞','🥐','🥖','🥨','🥯','🥞','🧀','🍖','🍗','🥩','🍔','🍟','🍕','🌭','🥪','🌮','🌯','🍳','🥘','🍲','🥣','🥗','🍿','🧈','🧂','🥫','🍱','🍘','🍙','🍚','🍛','🍜','🍝','🍠','🍢','🍣','🍤','🍥','🍨','🍧','🍦','🍩','🍪','🎂','🍰','🧁','🥧','🍫','🍬','🍭','🍮','🍯','🍼','🥛','☕','🫖','🍵','🍶','🍾','🍷','🍸','🍹','🍺','🍻','🥂','🥃','🥤','🧋','🧃','🧊'
        ]
    },
    {
        id: 'activity',
        name: 'ACTIVITY',
        iconClass: 'fas fa-running',
        emojis: [
            '👾','⚽','🏀','🏈','⚾','🥎','🎾','🏐','🏉','🎱','🏓','🏸','🥅','🏒','🥍','🏏','🪃','⛳','🪁','🏹','🎣','🤿','🥊','🥋','🎽','🛹','🛼','🛷','🎿','🏂','🪂','🏋️','🤼','🤸','⛹️','🤺','🤾','🏌️','🏇','🧘','🏄','🏊','🤽','🚣','🧗','🚴','🚵','🏆','🥇','🥈','🥉','🏅','🎖️','🎫','🎟️','🎭','🎨','🎬','🎤','🎧','🎼','🎹','🥁','🎸','🎺','🎻','🪕','🎲','🧩','🎳','🎯','🎮','🎰'
        ]
    },
    {
        id: 'travel',
        name: 'TRAVEL & PLACES',
        iconClass: 'fas fa-plane',
        emojis: [
            '🚗','🚕','🚙','🚌','🚎','🏎️','🚓','🚑','🚒','🚐','🛻','🚚','🚛','🚜','🛵','🚲','🛴','🛸','🚀','🚁','🛩️','✈️','🛫','🛬','⛵','🛥️','🚤','🚢','⚓','🛟','🚦','🚥','🚧','🗺️','🗿','🗽','🗼','🏰','🏯','⛰️','🏔️','🗻','🏕️','🏖️','🏜️','🏝️','🏡','🏢','🏥','🏫','🏛️','⛪','🕌','🕍','🌅','🌇','🌆','🌃','🌉','🪐','🌑','🌕','☀️','🌤️','⛈️','❄️','☔','🌀','🌈','🔥'
        ]
    },
    {
        id: 'objects',
        name: 'OBJECTS',
        iconClass: 'far fa-lightbulb',
        emojis: [
            '⌚','📱','💻','⌨️','🖥️','🖨️','🖱️','🖲️','🕹️','🗜️','💽','💾','💿','📀','📼','📷','📸','📹','🎥','📽️','🎞️','📞','📟','📠','📺','📻','🎙️','🎚️','🎛️','🧭','⏱️','⏳','📡','💡','🔦','🏮','🕯️','🪔','🗑️','🪞','🧳','🌂','☂️','🔑','🗝️','🔨','⛏️','🛠️','🗡️','🛡️','🔧','⚙️','🔩','⚖️','⛓️','🩹','🩺','🔬','🔭','🪛','🪚','🪜','🔗','📎','📌','📍','📝','💼','📁','📂','📅','📆','🗒️','📈','📉','📊','📋','📮','📫','📬','📦','📯','📜','📃','📑','🏷️','🎫','🎟️','🔍','🔎','✉️','📧','📨','📩','🧷','🧴','🧻','🧼','🧽','🪣','🧹','🧺','🧯','🛒','🚬'
        ]
    },
    {
        id: 'symbols',
        name: 'SYMBOLS',
        iconClass: 'fas fa-icons',
        emojis: [
            '💘','💖','💗','💓','💞','💕','💟','❣️','💔','❤️‍🔥','❤️‍🩹','❤️','🧡','💛','💚','💙','💜','🖤','🤍','🤎','💯','💯','💢','💬','👁️‍🗨️','🗯️','💭','💤','🌐','🌀','🛐','🎴','🃏','🀄','🔔','🔕','🔇','🔈','🔉','🔊','📢','📣','🚩','🏳️','🏴','🏴‍☠️','🕉️','✡️','☸️','☯️','✝️','☦️','☪️','☮️','🕎','♈','♉','♊','♋','♌','♍','♎','♏','♐','♑','♒','♓','🔀','🔁','🔂','▶️','⏩','⏭️','⏯️','◀️','⏪','⏮️','🔼','▼️','🔽','🎦','📶','📳','📴','🪬','🧿','🪙','🧱','🪵','🪨','🛢️'
        ]
    },
    {
        id: 'flags',
        name: 'FLAGS',
        iconClass: 'far fa-flag',
        emojis: [
            '🏁','🚩','🎌','🏴','🏳','🏳️‍🌈','🏳️‍⚧️','🏴‍☠️','🇦🇫','🇦🇱','🇩🇿','🇦🇩','🇦🇴','🇦🇷','🇦🇲','🇦🇺','🇦🇹','🇦🇿','🇧🇸','🇧🇭','🇧🇩','🇧🇪','🇧🇿','🇧🇯','🇧🇹','🇧🇴','🇧🇦','🇧🇷','🇧🇳','🇧🇬','🇰🇭','🇨🇲','🇨🇦','🇨🇱','🇨🇳','🇨🇴','🇨🇷','🇭🇷','🇨🇺','🇨🇾','🇨🇿','🇩🇰','🇩🇯','🇩🇴','🇪🇨','🇪🇬','🇸🇻','🇪🇪','🇪🇹','🇪🇺','🇫🇯','🇫🇮','🇫🇷','🇬🇦','🇬🇪','🇩🇪','🇬🇭','🇬🇷','🇬🇹','🇭🇹','🇭🇳','🇭🇰','🇭🇺','🇮🇸','🇮🇳','🇮🇩','🇮🇷','🇮🇶','🇮🇪','🇮🇱','🇮🇹','🇯🇲','🇯🇵','🇩🇪','🇰🇪','🇰🇼','🇰🇬','🇱🇦','🇱🇻','🇱🇧','🇱🇮','🇱🇹','🇱🇺','🇲🇾','🇲🇻','🇲🇱','🇲🇹','🇲🇽','🇲🇩','🇲🇨','🇲🇳','🇲🇪','🇲🇦','🇲🇿','🇲🇲'
        ]
    }
];

// ── EMOJI SEARCH KEYWORDS ──
const EMOJI_KEYWORDS = {
    '❤️': 'love heart red like', '😍': 'love eyes heart smile face happy', '👍': 'thumbs up ok yes like',
    '😂': 'laugh tears joy face happy lol', '🔥': 'fire hot lit trend', '👏': 'clap hand praise',
    '🙏': 'please pray thank you hands thanks', '🥺': 'pleading cry face sad beg', '😊': 'smile blush happy face',
    '🥰': 'love hearts face happy blush', '😘': 'kiss face love blow', '😮': 'gasp mouth open surprise face wow',
    '😢': 'cry tear sad face', '🙌': 'hooray hands high five celebrate', '🎉': 'party celebrate congrats',
    '🌟': 'star shine bright', '😀': 'smile face happy', '😃': 'smile face happy open mouth',
    '😄': 'smile face happy squint eyes', '😁': 'grin face happy teeth', '😆': 'laugh squint face happy',
    '😅': 'sweat smile face happy relived', '🤣': 'lol roll floor laughing face', '😇': 'angel halo innocent face',
    '🙂': 'slight smile face', '🙃': 'upside down face', '😉': 'wink face', '😌': 'relieved face calm',
    '😋': 'yum delicious face food tongue', '😛': 'tongue face stick out', '😝': 'squint tongue face stick out',
    '😜': 'wink tongue face stick out crazy', '🤪': 'zany face crazy goofy', '🤨': 'eyebrow face suspicious raise',
    '🧐': 'monocle face class gentleman', '🤓': 'nerd geek face glasses', '😎': 'cool sunglasses face',
    '🥸': 'disguise mask mustache face', '🤩': 'star eyes face wow', '🥳': 'party horn hat face celebrate',
    '😏': 'smirk face sly grin', '😒': 'unamused face bored glare', '😞': 'disappointed sad face',
    '😔': 'pensive sad face deep', '😟': 'worried face anxious', '😕': 'confused face unsure',
    '🙁': 'slight frown face sad', '☹️': 'frown sad face', '😣': 'persevere face struggle stress',
    '😖': 'confounded face stress', '😫': 'tired face exhausted yawn', '😩': 'weary face exhausted cry',
    '😭': 'sob cry tears face heavy sad', '😤': 'triumph steam nose face angry', '😠': 'angry face mad',
    '😡': 'pout angry red face mad', '🤬': 'swear curse symbols mouth face angry', '🤯': 'explode head mind blown face',
    '😳': 'blush flushed wide eyes face embarrassed', '🥵': 'hot red sweat tongue face sun', '🥶': 'cold blue teeth ice face',
    '😱': 'scream fear shock face gasp', '😨': 'fear scared face', '😰': 'sweat fear face anxious',
    '😥': 'sad relieved sweat face cry', '😓': 'sweat face stress downcast', '🤗': 'hug hands face open',
    '🤔': 'think hand chin face ponder', '🫣': 'peep eye hand face peek hide', '🤭': 'giggle hand mouth face',
    '🤫': 'shh quiet finger mouth whisper', '🤥': 'lie nose grow long face liar', '😶': 'no mouth silent face',
    '😐': 'neutral face flat straight', '😑': 'expressionless face flat closed eyes', '😬': 'grimace teeth face awkward',
    '🫠': 'melt smile hot face', '🙄': 'roll eyes face bored dismiss', '😯': 'hushed surprise face',
    '😦': 'frown open mouth face sad surprise', '😧': 'anguished face pain', '😲': 'astonished face shock gasp',
    '🥱': 'yawn mouth open hand sleep face', '😴': 'sleep zzz face closed eyes', '🤤': 'drool face delicious sleep',
    '😪': 'sleepy snot bubble face tired', '😵': 'dizzy eyes crossed face', '😵‍💫': 'dizzy spiral eyes face',
    '🤐': 'zipper mouth face secret', '🥴': 'woozy drunk face sick uneven', '🤢': 'nauseated green face vomit sick',
    '🤮': 'vomit spew face barf sick', '🤧': 'sneeze tissue face cold sick', '😷': 'mask medical face sick protection',
    '🤒': 'thermometer sick face temperature', '🤕': 'bandage head hurt face injury', '👎': 'thumbs down no dislike',
    '👊': 'fist punch hit face', '✊': 'fist raise power solid', '🤛': 'fist left punch', '🤜': 'fist right punch',
    '🤞': 'fingers crossed luck hope', '✌️': 'peace victory sign fingers', '🤟': 'love you hand sign gesture',
    '🤘': 'rock on horns hand sign gesture', '👌': 'ok hand sign okay perfect', '👈': 'point left finger hand',
    '👉': 'point right finger hand', '👆': 'point up finger hand', '👇': 'point down finger hand',
    '☝️': 'index point up hand', '✋': 'stop hand high five raise', '🤚': 'raised back of hand',
    '🖐️': 'hand splayed fingers spread', '🖖': 'vulcan salute hand space', '👋': 'wave hello goodbye hand',
    '🤙': 'call me hand phone sign', '💪': 'muscle flex power strong bicep', '🦾': 'robot arm power mechanical',
    '🖕': 'middle finger flip off hand', '✍️': 'write pen hand pencil', '🤝': 'handshake shake hands agreement partners',
    '👐': 'open hands hug reach', '🤲': 'palms up together request pray', '💅': 'nail polish manicure care',
    '🤳': 'selfie photo phone camera'
};

// ── Show WhatsApp-style expanded emoji sheet drawer ──
function showEmojiBottomSheet(msgId) {
    currentReactionMsgId = msgId;

    // Create overlay
    const overlay = document.createElement('div');
    overlay.className = 'emoji-bottom-sheet-overlay';

    // Create sheet
    const sheet = document.createElement('div');
    sheet.className = 'emoji-bottom-sheet';

    // Drag Handle
    const handle = document.createElement('div');
    handle.className = 'emoji-sheet-handle';
    sheet.appendChild(handle);

    // Header (Search Bar)
    const header = document.createElement('div');
    header.className = 'emoji-sheet-header';
    
    const searchContainer = document.createElement('div');
    searchContainer.className = 'emoji-search-container';
    
    const searchIcon = document.createElement('i');
    searchIcon.className = 'fas fa-search emoji-search-icon';
    searchContainer.appendChild(searchIcon);

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.id = 'emoji-search-input';
    searchInput.placeholder = 'Search';
    searchInput.autocomplete = 'off';
    searchContainer.appendChild(searchInput);

    header.appendChild(searchContainer);
    sheet.appendChild(header);

    // Content Area
    const content = document.createElement('div');
    content.className = 'emoji-sheet-content';

    // Populate Categories
    EMOJI_KEYBOARD_CATEGORIES.forEach(cat => {
        const section = document.createElement('div');
        section.className = 'emoji-category-section';
        section.id = 'emoji-sec-' + cat.id;

        const heading = document.createElement('div');
        heading.className = 'emoji-category-title';
        heading.textContent = cat.name;
        section.appendChild(heading);

        const grid = document.createElement('div');
        grid.className = 'emoji-category-grid';

        cat.emojis.forEach(em => {
            const btn = document.createElement('button');
            btn.className = 'emoji-sheet-btn';
            btn.textContent = em;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (currentReactionMsgId) {
                    triggerReactionOnMsg(currentReactionMsgId, em);
                }
                closeSheet();
            });
            grid.appendChild(btn);
        });

        section.appendChild(grid);
        content.appendChild(section);
    });

    sheet.appendChild(content);

    // Footer Navigation
    const footer = document.createElement('div');
    footer.className = 'emoji-sheet-footer';

    EMOJI_KEYBOARD_CATEGORIES.forEach(cat => {
        const footBtn = document.createElement('button');
        footBtn.className = 'emoji-footer-icon-btn';
        footBtn.innerHTML = `<i class="${cat.iconClass}"></i>`;
        footBtn.title = cat.name;
        footBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            // Scroll content area to category
            const targetSec = content.querySelector('#emoji-sec-' + cat.id);
            if (targetSec) {
                content.scrollTo({
                    top: targetSec.offsetTop - content.offsetTop,
                    behavior: 'smooth'
                });
            }
            // Toggle active footer button
            footer.querySelectorAll('.emoji-footer-icon-btn').forEach(btn => btn.classList.remove('active'));
            footBtn.classList.add('active');
        });
        footer.appendChild(footBtn);
    });

    // Default first footer button to active
    footer.firstChild.classList.add('active');
    sheet.appendChild(footer);

    overlay.appendChild(sheet);
    document.body.appendChild(overlay);

    // Close function
    const closeSheet = () => {
        overlay.classList.remove('active');
        sheet.classList.remove('active');
        setTimeout(() => {
            overlay.remove();
        }, 250);
    };

    // Close on overlay backdrop tap
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeSheet();
    });

    // Handle search input events
    searchInput.addEventListener('input', () => {
        const query = searchInput.value.toLowerCase().trim();
        const searchResultsId = 'emoji-sec-search-results';

        // Remove previous search section if it exists
        const prevSearchSec = content.querySelector('#' + searchResultsId);
        if (prevSearchSec) prevSearchSec.remove();

        if (!query) {
            // Show all normal categories and footer
            content.querySelectorAll('.emoji-category-section').forEach(sec => sec.style.display = 'flex');
            footer.style.display = 'flex';
        } else {
            // Hide normal categories and footer
            content.querySelectorAll('.emoji-category-section').forEach(sec => sec.style.display = 'none');
            footer.style.display = 'none';

            // Create Search Results section
            const searchSection = document.createElement('div');
            searchSection.className = 'emoji-category-section';
            searchSection.id = searchResultsId;

            const heading = document.createElement('div');
            heading.className = 'emoji-category-title';
            heading.textContent = 'Search Results';
            searchSection.appendChild(heading);

            const grid = document.createElement('div');
            grid.className = 'emoji-category-grid';

            const matched = [];
            const seen = new Set();
            EMOJI_KEYBOARD_CATEGORIES.forEach(cat => {
                cat.emojis.forEach(em => {
                    if (seen.has(em)) return;
                    const keywords = EMOJI_KEYWORDS[em] || '';
                    if (em.includes(query) || keywords.includes(query)) {
                        matched.push(em);
                        seen.add(em);
                    }
                });
            });

            if (matched.length > 0) {
                matched.forEach(em => {
                    const btn = document.createElement('button');
                    btn.className = 'emoji-sheet-btn';
                    btn.textContent = em;
                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (currentReactionMsgId) {
                            triggerReactionOnMsg(currentReactionMsgId, em);
                        }
                        closeSheet();
                    });
                    grid.appendChild(btn);
                });
            } else {
                const noResults = document.createElement('div');
                noResults.className = 'emoji-no-results';
                noResults.textContent = 'No matching emojis found';
                noResults.style.color = 'var(--text-muted)';
                noResults.style.fontSize = '0.9rem';
                noResults.style.padding = '20px 0';
                searchSection.appendChild(noResults);
            }

            searchSection.appendChild(grid);
            content.appendChild(searchSection);
        }
    });

    // Trigger animations
    setTimeout(() => {
        overlay.classList.add('active');
        sheet.classList.add('active');
        searchInput.focus();
    }, 10);
}

// ── Helper: find this user's current emoji on a message ──
function getMyReactionOnMsg(msgId) {
    if (!socket || !msgReactions[msgId]) return null;
    for (const [emoji, map] of Object.entries(msgReactions[msgId])) {
        if (map.has(socket.id)) return emoji;
    }
    return null;
}

// ── Apply reaction locally in memory + update DOM (instant 0ms) ──
function applyReactionLocally(msgId, emoji, socketId, nickname, profilePic, previousEmoji, action = 'toggle') {
    if (!msgId || !emoji) return;
    if (!msgReactions[msgId]) msgReactions[msgId] = {};

    // Remove previous reaction if user switched emoji
    if (previousEmoji && previousEmoji !== emoji && msgReactions[msgId][previousEmoji]) {
        msgReactions[msgId][previousEmoji].delete(socketId);
        if (msgReactions[msgId][previousEmoji].size === 0) delete msgReactions[msgId][previousEmoji];
    }

    if (!msgReactions[msgId][emoji]) msgReactions[msgId][emoji] = new Map();
    const map = msgReactions[msgId][emoji];

    if (action === 'add') {
        map.set(socketId, { nickname: nickname || 'Anonymous', profilePic: profilePic || null });
    } else if (action === 'remove') {
        map.delete(socketId);
    } else {
        // Toggle fallback
        if (map.has(socketId)) {
            map.delete(socketId);
        } else {
            map.set(socketId, { nickname: nickname || 'Anonymous', profilePic: profilePic || null });
        }
    }

    if (map.size === 0) delete msgReactions[msgId][emoji];

    renderReactions(msgId);
}

// ── Trigger reaction on specific message: instant optimistic UI + server sync + smooth scroll focus ──
function triggerReactionOnMsg(targetMsgId, emoji) {
    if (!targetMsgId || !emoji || !socket) return;
    const previousEmoji = getMyReactionOnMsg(targetMsgId);
    const isRemoving = (previousEmoji === emoji);
    const action = isRemoving ? 'remove' : 'add';

    // 1. Instant 0ms local optimistic UI
    applyReactionLocally(targetMsgId, emoji, socket.id, myNickname || 'Me', myProfilePic || null, previousEmoji, action);

    // 2. Real-time broadcast to room members
    socket.emit('toggle-reaction', { msgId: targetMsgId, emoji, previousEmoji, action });

    // 3. Smooth focus & auto-scroll to ensure reacted message stays nicely in view
    if (messagesContainer) {
        const msgEl = messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(targetMsgId)}"]`);
        if (msgEl) {
            msgEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }
}

// ── Show Instagram-style reaction sheet ──
function showReactionSheet(msgId) {
    const reactions = msgReactions[msgId] || {};
    // Collect all reactors across all emojis
    const allReactors = []; // { nickname, profilePic, emoji, isMe }
    Object.entries(reactions).forEach(([emoji, map]) => {
        map.forEach((user, sid) => {
            const { nickname, profilePic } = typeof user === 'object' ? user : { nickname: user, profilePic: null };
            const isMe = socket && sid === socket.id;
            allReactors.push({ nickname: isMe ? 'You' : nickname, profilePic, emoji, isMe });
        });
    });
    if (allReactors.length === 0) return;

    const overlay = document.createElement('div');
    overlay.className = 'reactions-sheet-overlay';

    const sheet = document.createElement('div');
    sheet.className = 'reactions-sheet';

    const handle = document.createElement('div');
    handle.className = 'reactions-sheet-handle';

    const title = document.createElement('div');
    title.className = 'reactions-sheet-title';
    title.textContent = 'Reactions';

    sheet.appendChild(handle);
    sheet.appendChild(title);

    allReactors.forEach(({ nickname, profilePic, emoji, isMe }) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'reactions-sheet-row';

        const av = document.createElement('div');
        av.className = 'reactions-sheet-avatar';
        if (profilePic) {
            const img = document.createElement('img');
            img.src = profilePic;
            img.alt = nickname;
            av.appendChild(img);
        } else {
            av.textContent = nickname.charAt(0).toUpperCase();
            av.style.background = getNicknameColor(nickname);
        }

        const nameEl = document.createElement('span');
        nameEl.className = 'reactions-sheet-name' + (isMe ? ' is-me' : '');
        nameEl.textContent = nickname;

        const emojiEl = document.createElement('span');
        emojiEl.className = 'reactions-sheet-emoji';
        emojiEl.textContent = emoji;

        rowEl.appendChild(av);
        rowEl.appendChild(nameEl);
        rowEl.appendChild(emojiEl);

        // If this is the current user's row, add a Remove button
        if (isMe) {
            const removeBtn = document.createElement('button');
            removeBtn.className = 'reactions-sheet-remove-btn';
            removeBtn.textContent = 'Remove';
            removeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                triggerReactionOnMsg(msgId, emoji);
                overlay.remove();
                if (messageInput) messageInput.focus();
            });
            rowEl.appendChild(removeBtn);
        }

        sheet.appendChild(rowEl);
    });

    overlay.appendChild(sheet);
    document.body.appendChild(overlay);

    // Close on overlay background tap
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
            overlay.remove();
            if (messageInput) messageInput.focus();
        }
    });
}

// ── Render reaction pills for a specific msgId ──
function renderReactions(msgId) {
    if (!msgId || !messagesContainer) return;
    const msgEl = messagesContainer.querySelector(`.message[data-msg-id="${CSS.escape(msgId)}"]`);
    const row = msgEl ? msgEl.querySelector('.reaction-row') : document.getElementById('reactions-' + msgId);
    if (!row) return;
    row.innerHTML = '';
    const reactions = msgReactions[msgId] || {};
    Object.entries(reactions).forEach(([emoji, map]) => {
        if (!map || map.size === 0) return;
        const pill = document.createElement('button');
        const isMine = socket && map.has(socket.id);
        pill.className = 'reaction-pill' + (isMine ? ' mine' : '');

        const emSpan = document.createElement('span');
        emSpan.textContent = emoji;
        const countSpan = document.createElement('span');
        countSpan.textContent = map.size;

        pill.appendChild(emSpan);
        
        // Hide count only if total reactions on this emoji is 1 and room has 2 or fewer participants
        if (map.size > 1 || currentRoomUsersCount > 2) {
            pill.appendChild(countSpan);
        }

        // Tap the pill → open the reactions sheet
        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            showReactionSheet(msgId);
        });

        row.appendChild(pill);
    });
}


// ── Reply bar management ──
function setReply({ msgId, nickname, preview }) {
    replyingTo = { msgId, nickname, preview };

    // Remove existing bar if any
    if (replyBarEl) replyBarEl.remove();

    const chatInputArea = document.querySelector('.chat-input-area');
    if (!chatInputArea) return;

    replyBarEl = document.createElement('div');
    replyBarEl.className = 'reply-preview-bar';

    const inner = document.createElement('div');
    inner.className = 'reply-preview-inner';

    const nameEl = document.createElement('div');
    nameEl.className = 'reply-preview-name';
    nameEl.textContent = nickname;

    const textEl = document.createElement('div');
    textEl.className = 'reply-preview-text';
    textEl.textContent = preview;

    inner.appendChild(nameEl);
    inner.appendChild(textEl);

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'reply-cancel-btn';
    cancelBtn.innerHTML = '&times;';
    cancelBtn.addEventListener('mousedown', (e) => e.preventDefault());
    cancelBtn.addEventListener('click', clearReply);

    replyBarEl.appendChild(inner);
    replyBarEl.appendChild(cancelBtn);

    chatInputArea.insertBefore(replyBarEl, chatInputArea.firstChild);
    // Call focus immediately — mobile browsers require it to be inside the
    // user gesture (tap) context to open the keyboard. The layout is protected
    // by flex-shrink:0 on .chat-input-area so the textarea stays visible.
    if (messageInput) messageInput.focus();
}

function clearReply() {
    replyingTo = null;
    if (replyBarEl) { replyBarEl.remove(); replyBarEl = null; }
    if (_isMessageInputFocused || !_isMobileUA()) {
        setTimeout(() => {
            if (messageInput && !messageInput.disabled) messageInput.focus();
        }, 50);
    }
}

// ── Scroll to quoted message and flash it ──
function scrollToMessage(msgId) {
    if (!msgId) return;
    const target = messagesContainer.querySelector('[data-msg-id="' + msgId + '"]');
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('flash-highlight');
    void target.offsetWidth; // force reflow to restart animation
    target.classList.add('flash-highlight');
    setTimeout(() => target.classList.remove('flash-highlight'), 1400);
}

// ── Voice Bubble Playback ──
const _voiceData   = {};   // bubbleId → audio src (base64)
const _voiceAudios = {};   // bubbleId → Audio instance


function toggleVoiceBubble(bubbleId) {
    const src = _voiceData[bubbleId];
    if (!src) return;

    let audio = _voiceAudios[bubbleId];
    const playBtnI = document.querySelector('#' + bubbleId + ' .voice-bubble-play i');
    const dur      = document.getElementById('dur-' + bubbleId);

    if (!audio) {
        audio = new Audio();
        audio.preload = 'auto';
        audio.setAttribute('playsinline', 'true');
        audio.src = src;
        _voiceAudios[bubbleId] = audio;

        audio.ontimeupdate = () => {
            const pct = (audio.duration && isFinite(audio.duration)) ? (audio.currentTime / audio.duration) * 100 : 0;
            updateWaveformProgress(bubbleId, pct);
            if (dur) dur.textContent = formatSeconds(Math.floor(audio.currentTime));
        };
        audio.onended = () => {
            if (playBtnI) playBtnI.className = 'fas fa-play';
            updateWaveformProgress(bubbleId, 0);
        };
        audio.onerror = () => {
            if (playBtnI) playBtnI.className = 'fas fa-play';
        };
    }

    if (audio.paused) {
        // Pause all others
        Object.entries(_voiceAudios).forEach(([id, a]) => {
            if (id !== bubbleId && !a.paused) {
                a.pause();
                const otherI = document.querySelector('#' + id + ' .voice-bubble-play i');
                if (otherI) otherI.className = 'fas fa-play';
            }
        });
        if (playBtnI) playBtnI.className = 'fas fa-pause';
        const p = audio.play();
        if (p && typeof p.catch === 'function') {
            p.catch((err) => {
                console.warn('Voice playback failed:', err);
                if (playBtnI) playBtnI.className = 'fas fa-play';
            });
        }
    } else {
        audio.pause();
        if (playBtnI) playBtnI.className = 'fas fa-play';
    }
}

function seekVoiceBubble(event, bubbleId) {
    if (!_voiceData[bubbleId]) return;
    if (!_voiceAudios[bubbleId]) toggleVoiceBubble(bubbleId);
    const audio = _voiceAudios[bubbleId];
    if (!audio || !audio.duration || !isFinite(audio.duration)) return;
    
    const target = event.currentTarget || event.target;
    if (!target) return;
    const rect  = target.getBoundingClientRect();
    
    // Extract clientX from touch or mouse event
    const clientX = (event.touches && event.touches[0]) ? event.touches[0].clientX : event.clientX;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
}

function updateWaveformProgress(bubbleId, pct) {
    const container = document.getElementById('waveform-container-' + bubbleId);
    if (!container) return;
    const bars = container.querySelectorAll('.waveform-bar');
    const activeCount = Math.round((pct / 100) * bars.length);
    bars.forEach((bar, idx) => {
        if (idx < activeCount) {
            bar.classList.add('active');
        } else {
            bar.classList.remove('active');
        }
    });
}

function appendSystemMessage(text) {
    if (!messagesContainer) return;
    const msgDiv = document.createElement('div');
    msgDiv.classList.add('system-message');
    msgDiv.textContent = text;
    const typingIndicatorEl = document.getElementById('typing-indicator');
    if (typingIndicatorEl && typingIndicatorEl.parentNode === messagesContainer) {
        messagesContainer.insertBefore(msgDiv, typingIndicatorEl);
    } else {
        messagesContainer.appendChild(msgDiv);
    }
    scrollToBottom(true);
}

function getNicknameColor(name) {
    if (!name) return '#ccc';
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    return `hsl(${Math.abs(hash) % 360}, 70%, 50%)`;
}

function getAvatar(name, profilePic) {
    if (profilePic) return `<div class="avatar"><img src="${profilePic}" loading="lazy" decoding="async" alt="Avatar"></div>`;
    const initial = name ? name.charAt(0).toUpperCase() : '?';
    return `<div class="avatar" style="background: ${getNicknameColor(name)}">${initial}</div>`;
}

function compressImage(base64Str, maxWidth, maxHeight, quality, callback) {
    const img = new Image();
    img.src = base64Str;
    img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;

        if (width > height) {
            if (width > maxWidth) {
                height = Math.round((height * maxWidth) / width);
                width = maxWidth;
            }
        } else {
            if (height > maxHeight) {
                width = Math.round((width * maxHeight) / height);
                height = maxHeight;
            }
        }

        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);

        const compressedBase64 = canvas.toDataURL('image/jpeg', quality); // Full HD quality
        callback(compressedBase64);
    };
    img.onerror = (err) => {
        console.error("Image loading failed for compression:", err);
        callback(base64Str);
    };
}

/* ══════════════════════════════════════
   Profile Picture Crop Modal Engine
   ══════════════════════════════════════ */
let _cropImg = null;       // source Image object
let _cropX = 0;            // pan offset X
let _cropY = 0;            // pan offset Y
let _cropScale = 1;        // zoom level
let _cropDragging = false;
let _cropDragStartX = 0;
let _cropDragStartY = 0;
let _cropDragOriginX = 0;
let _cropDragOriginY = 0;
let _cropPinchDist = 0;
let _cropCircleR = 0;      // radius of crop circle in canvas px
let _cropCanvasW = 0;
let _cropCanvasH = 0;

function openCropModal(src) {
    const modal = document.getElementById('crop-modal');
    const canvas = document.getElementById('crop-canvas');
    const wrap = document.getElementById('crop-canvas-wrap');
    const zoomSlider = document.getElementById('crop-zoom');
    if (!modal || !canvas || !wrap) return;

    // Show modal first so that wrap has physical dimensions!
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
    updateThemeColor();

    _cropImg = new Image();
    _cropImg.onload = () => {
        const dpr = window.devicePixelRatio || 1;
        _cropCanvasW = wrap.clientWidth || 400;
        _cropCanvasH = wrap.clientHeight || 340;

        // Size canvas with device pixel ratio scaling for high DPI (Retina) displays
        canvas.width  = _cropCanvasW * dpr;
        canvas.height = _cropCanvasH * dpr;
        canvas.style.width  = _cropCanvasW + 'px';
        canvas.style.height = _cropCanvasH + 'px';

        _cropCircleR = Math.min(_cropCanvasW, _cropCanvasH) * 0.42;

        // Position the circle overlay div
        const overlay = document.getElementById('crop-circle-overlay');
        const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
        overlay.style.left   = (cx - _cropCircleR) + 'px';
        overlay.style.top    = (cy - _cropCircleR) + 'px';
        overlay.style.width  = (_cropCircleR * 2) + 'px';
        overlay.style.height = (_cropCircleR * 2) + 'px';

        // Fit image to fill circle by default
        const minDim = Math.min(_cropImg.width, _cropImg.height);
        _cropScale = (_cropCircleR * 2) / minDim;
        _cropX = _cropCanvasW / 2 - (_cropImg.width  * _cropScale) / 2;
        _cropY = _cropCanvasH / 2 - (_cropImg.height * _cropScale) / 2;

        zoomSlider.min   = (_cropCircleR * 2 / Math.max(_cropImg.width, _cropImg.height)).toFixed(3);
        zoomSlider.max   = 5;
        zoomSlider.value = _cropScale;

        renderCrop();
    };
    _cropImg.src = src;
}

function renderCrop() {
    const canvas = document.getElementById('crop-canvas');
    if (!canvas || !_cropImg) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    
    ctx.save();
    ctx.scale(dpr, dpr); // scale context to support high-DPI preview sharpness
    ctx.drawImage(_cropImg, _cropX, _cropY, _cropImg.width * _cropScale, _cropImg.height * _cropScale);
    ctx.restore();
}

function closeCropModal() {
    const modal = document.getElementById('crop-modal');
    if (modal) modal.classList.remove('open');
    document.body.style.overflow = '';
    updateThemeColor();
    _cropImg = null;
}

function applyCrop() {
    if (!_cropImg) return;
    const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
    const r  = _cropCircleR;
    const out = 1200; // Ultra HD avatar — 1200×1200

    // Map crop circle center back to image coordinates
    const srcX = (cx - r - _cropX) / _cropScale;
    const srcY = (cy - r - _cropY) / _cropScale;
    const srcS = (r * 2) / _cropScale;

    const offscreen = document.createElement('canvas');
    offscreen.width  = out;
    offscreen.height = out;
    const ctx = offscreen.getContext('2d');

    // Clip to circle
    ctx.beginPath();
    ctx.arc(out / 2, out / 2, out / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();

    ctx.drawImage(_cropImg, srcX, srcY, srcS, srcS, 0, 0, out, out);

    // Export with high-quality JPEG compression (0.95 quality for ultra HD rendering)
    const result = offscreen.toDataURL('image/jpeg', 1.0);
    myProfilePic = result;
    if (avatarPreviewImg) {
        avatarPreviewImg.src = result;
        avatarPreviewImg.classList.remove('hidden');
        avatarPreviewImg.style.objectFit = 'cover';
    }
    if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
    closeCropModal();
}

// ── Crop event wiring (called once from initLightbox area) ──
function initCropModal() {
    const wrap      = document.getElementById('crop-canvas-wrap');
    const zoomSlider = document.getElementById('crop-zoom');
    const useBtn    = document.getElementById('crop-use-btn');
    const cancelBtn = document.getElementById('crop-cancel-btn');
    if (!wrap) return;

    // Confirm / Cancel
    if (useBtn)    addFastClickListener(useBtn, applyCrop);
    if (cancelBtn) addFastClickListener(cancelBtn, closeCropModal);

    // Zoom slider
    if (zoomSlider) {
        zoomSlider.addEventListener('input', () => {
            const newScale = parseFloat(zoomSlider.value);
            // Zoom toward center of circle
            const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
            _cropX = cx - (cx - _cropX) * (newScale / _cropScale);
            _cropY = cy - (cy - _cropY) * (newScale / _cropScale);
            _cropScale = newScale;
            clampCrop();
            renderCrop();
        });
    }

    // Mouse drag
    wrap.addEventListener('mousedown', (e) => {
        _cropDragging = true;
        _cropDragStartX = e.clientX;
        _cropDragStartY = e.clientY;
        _cropDragOriginX = _cropX;
        _cropDragOriginY = _cropY;
    });
    window.addEventListener('mousemove', (e) => {
        if (!_cropDragging) return;
        _cropX = _cropDragOriginX + (e.clientX - _cropDragStartX);
        _cropY = _cropDragOriginY + (e.clientY - _cropDragStartY);
        clampCrop();
        renderCrop();
    });
    window.addEventListener('mouseup', () => { _cropDragging = false; });

    // Touch drag
    wrap.addEventListener('touchstart', (e) => {
        if (e.touches.length === 1) {
            _cropDragging = true;
            _cropDragStartX = e.touches[0].clientX;
            _cropDragStartY = e.touches[0].clientY;
            _cropDragOriginX = _cropX;
            _cropDragOriginY = _cropY;
        } else if (e.touches.length === 2) {
            _cropDragging = false;
            _cropPinchDist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
        }
        e.preventDefault();
    }, { passive: false });

    wrap.addEventListener('touchmove', (e) => {
        if (e.touches.length === 1 && _cropDragging) {
            _cropX = _cropDragOriginX + (e.touches[0].clientX - _cropDragStartX);
            _cropY = _cropDragOriginY + (e.touches[0].clientY - _cropDragStartY);
            clampCrop();
            renderCrop();
        } else if (e.touches.length === 2) {
            const dist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
            const delta = dist / _cropPinchDist;
            const newScale = Math.min(5, Math.max(parseFloat(zoomSlider.min), _cropScale * delta));
            const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
            _cropX = cx - (cx - _cropX) * (newScale / _cropScale);
            _cropY = cy - (cy - _cropY) * (newScale / _cropScale);
            _cropScale = newScale;
            if (zoomSlider) zoomSlider.value = _cropScale;
            _cropPinchDist = dist;
            clampCrop();
            renderCrop();
        }
        e.preventDefault();
    }, { passive: false });

    wrap.addEventListener('touchend', () => { _cropDragging = false; });

    // Scroll-to-zoom on desktop
    wrap.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 1.08 : 0.93;
        const newScale = Math.min(5, Math.max(parseFloat(zoomSlider.min || 0.1), _cropScale * delta));
        const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
        _cropX = cx - (cx - _cropX) * (newScale / _cropScale);
        _cropY = cy - (cy - _cropY) * (newScale / _cropScale);
        _cropScale = newScale;
        if (zoomSlider) zoomSlider.value = _cropScale;
        clampCrop();
        renderCrop();
    }, { passive: false });
}

function clampCrop() {
    // Ensure the crop circle is always fully covered by the image
    const cx = _cropCanvasW / 2, cy = _cropCanvasH / 2;
    const r  = _cropCircleR;
    const iw = _cropImg ? _cropImg.width  * _cropScale : 0;
    const ih = _cropImg ? _cropImg.height * _cropScale : 0;
    // Max allowed pan: right/bottom edge of image must reach left/top edge of circle
    const maxX = cx - r;
    const maxY = cy - r;
    // Min allowed pan: left/top edge of image must reach right/bottom edge of circle
    const minX = cx + r - iw;
    const minY = cy + r - ih;
    _cropX = Math.min(maxX, Math.max(minX, _cropX));
    _cropY = Math.min(maxY, Math.max(minY, _cropY));
}

/* ══════════════════════════════════════
   Chat Members Modal Logic
   ══════════════════════════════════════ */
let _cachedRoomUsers = [];

function initMembersModal() {
    const btn = document.getElementById('members-btn');
    const modal = document.getElementById('members-modal');
    const closeBtn = document.getElementById('members-close-btn');

    if (btn && modal) {
        // Use direct touch + click listeners for guaranteed first-tap on iOS/Android
        // (addFastClickListener has a 350ms debounce that blocks the very first tap)
        const openMembersModal = () => {
            try { updateMembersList(_cachedRoomUsers); } catch(e) {}
            if (socket && currentRoomID) {
                socket.emit('request-room-users', { roomID: currentRoomID });
            }
            modal.classList.add('open');
            document.body.style.overflow = 'hidden';
            updateThemeColor();
        };
        let _membersTouchHandled = false;
        btn.addEventListener('touchstart', () => {}, { passive: true }); // enable :active on iOS
        btn.addEventListener('touchend', (e) => {
            e.preventDefault();
            _membersTouchHandled = true;
            openMembersModal();
            setTimeout(() => { _membersTouchHandled = false; }, 500);
        }, { passive: false });
        btn.addEventListener('click', () => {
            if (!_membersTouchHandled) openMembersModal();
        });
    }

    if (closeBtn && modal) {
        addFastClickListener(closeBtn, () => {
            modal.classList.remove('open');
            document.body.style.overflow = '';
            updateThemeColor();
        });
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.classList.remove('open');
                document.body.style.overflow = '';
                updateThemeColor();
            }
        });
    }
}

function updateMembersList(usersList) {
    const listWrap = document.getElementById('members-list-wrap');
    const badge = document.getElementById('members-badge');
    if (!listWrap) return;

    if (Array.isArray(usersList) && usersList.length > 0) {
        _cachedRoomUsers = usersList;
    } else if (!usersList || usersList.length === 0) {
        if (_cachedRoomUsers && _cachedRoomUsers.length > 0) {
            usersList = _cachedRoomUsers;
        } else {
            usersList = [{
                id: (socket && socket.id) || 'me',
                nickname: myNickname || 'You',
                profilePic: myProfilePic || null,
                isAdmin: amIAdmin
            }];
            _cachedRoomUsers = usersList;
        }
    }

    // Update badge count
    if (badge) {
        badge.textContent = usersList.length;
        badge.style.display = usersList.length > 0 ? 'flex' : 'none';
    }

    // Update header online status text
    if (onlineStatus) {
        onlineStatus.textContent = usersList.length > 0 ? `${usersList.length} online` : 'Online';
        onlineStatus.style.color = 'var(--accent)';
    }

    listWrap.innerHTML = '';
    
    // Find the admin user to check if current socket is the admin
    const adminMember = usersList.find(u => u.isAdmin);
    const adminSocketId = adminMember ? adminMember.id : null;
    amIAdmin = (socket && socket.id === adminSocketId); // update global
    updateAdminUI(); // show/hide invite btn + share section

    usersList.forEach(u => {
        const isMe = (socket && u.id === socket.id) || (u.nickname === myNickname);
        const item = document.createElement('div');
        item.className = 'member-item';

        let avatarHtml = '';
        if (u.profilePic) {
            avatarHtml = `<div class="member-avatar-wrap"><img src="${u.profilePic}" alt="${escapeHtml(u.nickname)}"></div>`;
        } else {
            const initial = u.nickname ? u.nickname.charAt(0).toUpperCase() : '?';
            avatarHtml = `<div class="member-avatar-wrap" style="background: ${getNicknameColor(u.nickname)}">${initial}</div>`;
        }

        let badgesHtml = '';
        if (isMe) {
            badgesHtml += '<span class="member-you-badge">You</span>';
        }
        if (u.isAdmin) {
            badgesHtml += '<span class="member-admin-badge">Admin</span>';
        }

        let kickBtnHtml = '';
        if (amIAdmin && !isMe) {
            kickBtnHtml = `
                <button class="member-remove-btn" data-socket-id="${u.id}" title="Remove Member">
                    <i class="fas fa-user-minus"></i> Remove
                </button>
            `;
        }

        item.innerHTML = `
            ${avatarHtml}
            <span class="member-name">${escapeHtml(u.nickname || 'Anonymous')}</span>
            ${badgesHtml}
            ${kickBtnHtml}
        `;

        // Wire up kick button click
        const kickBtn = item.querySelector('.member-remove-btn');
        if (kickBtn) {
            addFastClickListener(kickBtn, (e) => {
                if (e && e.stopPropagation) e.stopPropagation();
                const targetId = kickBtn.dataset.socketId;
                if (confirm(`Are you sure you want to remove ${u.nickname} from the chat?`)) {
                    if (socket) {
                        socket.emit('kick-user', { targetSocketId: targetId });
                    }
                }
            });
        }

        listWrap.appendChild(item);
    });
}


// ── Context-Aware AI Smart Reply Engine (v2) ──
// Reads last 5 messages, detects intent/topic/tone, generates natural contextual replies.
function generateAISmartReplies() {
    // ── Helpers ──
    const recentMsgs = chatHistory.slice(-5);
    const lastMsg    = chatHistory[chatHistory.length - 1];
    const prevMsg    = chatHistory[chatHistory.length - 2];

    // Build a context string from recent messages (excluding my own last message)
    const contextTexts = recentMsgs
        .filter(m => !m.isSentByMe)
        .map(m => (m.message || '').toLowerCase().trim());
    const ctxFull = contextTexts.join(' ');

    const t  = lastMsg ? (lastMsg.message || '').toLowerCase().trim() : '';
    const ct = ctxFull; // combined recent context
    const has = (re) => re.test(t);
    const ctxHas = (re) => re.test(ct);

    // ── Empty chat ──
    if (!lastMsg || chatHistory.length === 0) {
        return [
            "Hey! 👋 How's it going?",
            "Hello! What's new? 😊",
            "Hi there! What's up?",
            "Yo! What brings you here?",
            "Hey hey! Long time no chat 😄",
            "Oh hey! What's the plan today?",
            "Hi! Hope your day is going well 🌟"
        ];
    }

    // ── Last message was sent by ME → show follow-up prompts ──
    if (lastMsg.isSentByMe) {
        // If I asked a question, show waiting replies
        if (t.includes('?')) {
            return [
                "Just checking if you saw this 👀",
                "Let me know when you're free! 😊",
                "No rush, reply whenever 😊",
                "You there? 👀",
                "Catch you later then!",
                "Take your time! 🙌",
                "Ping me when you're back!"
            ];
        }
        return [
            "Let me know what you think! 😊",
            "Talk to you soon!",
            "Whenever you get a chance 👍",
            "No rush, reply when you can.",
            "Have a great day! 🌟",
            "Let's catch up soon!",
            "Catch you later! 👋"
        ];
    }

    // ── DETECT INTENT (ordered from most specific to most general) ──

    // 1. GREETINGS
    if (!t ||
        /^(hi+|hey+|hello+|hlo+|yo+|sup+|wassup|wsp|howdy|hola|salam|namaste|heyya|ahoy|good\s*(morning|evening|afternoon|day))\b/.test(t) ||
        /^(hi|hey|hello|yo)\s+(bro|man|dude|buddy|guys|yaar|bhai|sir|sis|there|all)\b/.test(t)
    ) {
        const otherName = lastMsg.nickname ? lastMsg.nickname.split(' ')[0] : '';
        return [
            `Hey${otherName ? ' ' + otherName : ''}! 👋 How's it going?`,
            "Hello! Hope you're doing great 😊",
            "Hi there! What's up? 😄",
            "Heyyy! What's new with you?",
            "Yo! How's your day been? 🙌",
            "Hey! Great to hear from you! 😊",
            "Oh hey! What's the plan today?",
            "Heyy! How have you been lately?"
        ];
    }

    // 2. WHAT ARE YOU DOING
    if (/\b(wyd|wdyd|watcha\s*doing|what\s+(r\s+u|are\s+you|u)\s+(doing|up\s+to))\b/.test(t) ||
        /kya\s*(kar|kr|chal)\s*(rh|ra|ri|rhe)?/.test(t)
    ) {
        return [
            "Just chilling 😌 you?",
            "Nothing much, just chatting! You?",
            "Getting some work done. You?",
            "Relaxing at home 🏠 hbu?",
            "Just watching something 📺 you?",
            "Listening to music 🎵 what about you?",
            "Just about to eat, hbu?",
            "Working on a few things. You?"
        ];
    }

    // 3. HOW ARE YOU
    if (/how\s+(are\s+you|r\s+u|u\s+doing|have\s+you\s+been|is\s+life)/.test(t) ||
        /how'?s?\s+(it\s+going|life|things|everything|\bu\b)/.test(t) ||
        /\b(hru|kaisa|kaise|kese)\b/.test(t) ||
        /\byou\s+ok\b/.test(t)
    ) {
        return [
            "Doing great, thanks! 😊 How about you?",
            "All good here! What's new with you?",
            "Pretty busy but managing well! You?",
            "Can't complain! How have you been?",
            "Feeling awesome today! 🌟 You?",
            "A bit tired but doing fine. You?",
            "Super! How are things with you?",
            "Honestly, feeling great! 🎉 You?"
        ];
    }

    // 4. WHERE ARE YOU / LOCATION
    if (/\bwhere\b.*(are\s+you|r\s+u|\bu\b)/.test(t) ||
        /\b(kahan|reached|arrived|your\s+location)\b/.test(t)
    ) {
        return [
            "I'm at home right now 🏠",
            "On my way! Almost there.",
            "Still at work/school 📚",
            "Stuck in traffic 😩",
            "Just reached! 🎉",
            "Almost there, give me 5 mins!",
            "At a café right now ☕",
            "Just got back home actually!"
        ];
    }

    // 5. WHEN / TIME
    if (/\bwhen\b.*(are\s+you|r\s+u|\bu\b|coming|free)/.test(t) ||
        /\b(what\s+time|how\s+long|be\s+there|till\s+when|kab)\b/.test(t)
    ) {
        return [
            "In a few minutes!",
            "Give me about an hour.",
            "Whenever works best for you 😊",
            "I'm free after 6 PM.",
            "Right now, if you're ready!",
            "Give me 10–15 minutes!",
            "How about this weekend? 😊",
            "Soon! Just finishing something up."
        ];
    }

    // 6. FREE / BUSY
    if (/\b(are\s+you\s+free|r\s+u\s+free|you\s+free|free\s+tonight|free\s+today|busy\s+now|are\s+you\s+busy|khali)\b/.test(t)) {
        return [
            "Yes, totally free! What's up? 😊",
            "A bit busy right now, can we talk later?",
            "Yeah, what's on your mind?",
            "Free in about 10 minutes!",
            "Unfortunately pretty busy right now 😅",
            "Free all evening! What's the plan?",
            "Half-busy, but go ahead! 😊",
            "Just finishing up, give me 5 mins."
        ];
    }

    // 7. THANK YOU
    if (/\b(thanks?|thank\s+you|ty|thx|thnx|tq|shukriya|dhanyawad|cheers)\b/.test(t)) {
        return [
            "You're welcome! 😊",
            "Anytime! Happy to help 🙌",
            "No problem at all!",
            "My pleasure! 😄",
            "Of course! Let me know if you need more.",
            "Don't mention it! 😊",
            "Sure thing! Glad I could help.",
            "Always here for you! 💪"
        ];
    }

    // 8. SORRY / APOLOGY
    if (/\b(sorry|my\s+bad|oops|excuse\s+me|forgive|maaf|pardon|apologi)\b/.test(t)) {
        return [
            "No worries! 😊",
            "It's totally fine, don't stress about it.",
            "All good! Happens to the best of us 😄",
            "Don't worry about it at all!",
            "It's okay, I understand 😊",
            "No hard feelings! 🙌",
            "It's fine, seriously!",
            "We all make mistakes — no biggie! 😄"
        ];
    }

    // 9. LAUGHING / FUNNY
    if (/\b(haha|hehe|lol|lmao|lmfao|rofl|xd|ikr|bruh)\b/.test(t) ||
        t.includes('😂') || t.includes('🤣') || t.includes('💀')
    ) {
        return [
            "😂 That's actually hilarious!",
            "Haha! Right?! 😄",
            "Lol, I can't 😂",
            "I'm literally crying 🤣",
            "Okay that sent me 💀",
            "Haha made my day! 😂",
            "Lmao classic 😂",
            "Stop it I can't breathe 🤣"
        ];
    }

    // 10. AGREEMENT / YES / OK
    if (/^(ok|okay|fine|sure|yes|yeah|yep|cool|awesome|great|perfect|alright|aight|bet|yup|absolutely|haan|ji|bilkul|k|kk)\b/.test(t) ||
        /\b(sounds good|noted|got it|deal|agreed)\b/.test(t)
    ) {
        // Check what topic was discussed earlier to generate a contextual follow-up
        const prevText = prevMsg ? (prevMsg.message || '').toLowerCase() : '';
        if (/plan|meet|hang|trip|party/.test(prevText) || /plan|meet|hang|trip|party/.test(ct)) {
            return [
                "Perfect! Can't wait 🎉",
                "Great, let's lock it in! 🗓️",
                "Awesome, it's a plan then! 🙌",
                "Let's go! So excited 🚀",
                "Love it! See you then 😄",
                "Deal! Count me in 🤝",
                "Yes!! This is going to be fun 🎉"
            ];
        }
        return [
            "Awesome, sounds like a plan! 🎉",
            "Great! Talk to you then 😊",
            "Perfect. Let's do it! 🙌",
            "Cool, works for me! 👍",
            "Alright, noted 👍",
            "Brilliant! Let's go 🚀",
            "Deal! 🤝",
            "We're on the same page then!"
        ];
    }

    // 11. NO / DISAGREE
    if (/^(no|nope|nah|nay|never|nahi|na)\b/.test(t) ||
        /\bnot\s+really\b/.test(t) ||
        /\bcan'?t\s+(make|come|join)\b/.test(t)
    ) {
        return [
            "Oh okay, no worries at all 😊",
            "Got it, maybe next time!",
            "Alright, understood 👍",
            "No pressure! Let me know if you change your mind.",
            "Fair enough! 😊",
            "That's completely fine!",
            "No biggie, we'll figure something else out.",
            "Okay, maybe another time then? 😊"
        ];
    }

    // 12. FAREWELL / BYE
    if (/\b(bye|goodbye|see\s+ya|see\s+you|talk\s+later|gn|goodnight|good\s+night|ttyl|take\s+care|cya|alvida|ciao|tc|byee)\b/.test(t)) {
        const isNight = /gn|goodnight|good\s+night|sleep/.test(t);
        return isNight ? [
            "Good night! Sleep well 😴🌙",
            "Sweet dreams! 🌙",
            "Good night! Talk tomorrow 😊",
            "Night night! Take care 🌙",
            "Sleep tight! 😴",
            "Good night! Rest well 🌙💤",
            "Night! Catch you tomorrow 👋"
        ] : [
            "Take care! 👋😊",
            "Bye! Talk soon 😊",
            "See you! Have a great day 🌟",
            "Until next time! 👋",
            "Catch you later! 😄",
            "Bye bye! Stay safe 🙌",
            "Talk to you later! 👋"
        ];
    }

    // 13. LOVE / AFFECTION / COMPLIMENTS
    if (/\b(love\s+you|miss\s+you|i\s+love|you'?re\s+(cute|sweet|beautiful|amazing|the\s+best)|i\s+miss)\b/.test(t) ||
        t.includes('❤') || t.includes('🥰') || t.includes('💕') || t.includes('😍')
    ) {
        return [
            "Aww, that's so sweet! 🥰",
            "That means so much, thank you! ❤️",
            "You're amazing too! 😊",
            "Aww, I feel the same way! 💕",
            "Stop, you're making me smile! 😊",
            "Right back at you! ❤️",
            "You just made my day! 🌟",
            "You're too sweet! 🥰"
        ];
    }

    // 14. FOOD / EATING
    if (/\b(food|eating|lunch|dinner|breakfast|hungry|snack|restaurant|cook|meal|pizza|burger|chai|coffee|tea|khana|biryani|noodles|sushi|ordering)\b/.test(t)) {
        return [
            "Ooh, that sounds delicious! 😋",
            "Now I'm hungry just thinking about it!",
            "Let's grab food together sometime! 🍕",
            "Yes! What are you having?",
            "Send me some! 😂",
            "Now I'm starving 😩",
            "Is it good? Give me a review! 😄",
            "Yum! What's cooking? 👨‍🍳"
        ];
    }

    // 15. WORK / STUDY / EXAMS
    if (/\b(work|office|job|meeting|deadline|exam|study|assignment|project|college|school|class|homework)\b/.test(t)) {
        return [
            "That sounds hectic! You got this 💪",
            "Wow, busy day! How's it going?",
            "Good luck with that! 🌟",
            "Need any help? Let me know!",
            "You'll crush it! 💪",
            "Take a break if you need one 😊",
            "Almost there, keep going! 🚀",
            "Let me know how it goes! 🤞"
        ];
    }

    // 16. HEALTH / SICK / TIRED
    if (/\b(sick|fever|cold|headache|tired|exhausted|not\s+well|ill|hospital|doctor|medicine|rest|sleep)\b/.test(t)) {
        return [
            "Oh no! Get well soon 🌸",
            "Take care of yourself! Rest up 💙",
            "Hope you feel better real soon! 🌟",
            "Sending good vibes your way 💙",
            "Make sure to drink plenty of water! 💧",
            "Rest up, you'll be fine soon 💪",
            "Take it easy today, okay? 🌸",
            "Feel better! I'm here if you need anything 💙"
        ];
    }

    // 17. SAD / STRUGGLING / VENTING
    if (/\b(sad|upset|depressed|crying|stressed|anxious|lonely|heartbroken|bored|rough|low|down|overwhelmed)\b/.test(t) ||
        /\b(bad\s+day|not\s+okay|not\s+good|feeling\s+low|going\s+through)\b/.test(t)
    ) {
        return [
            "Aww, I'm really sorry to hear that 😢",
            "I'm here for you, talk to me 💙",
            "That sounds really tough. Sending hugs! 🤗",
            "You've got this, I believe in you! 💪",
            "Things will get better, I promise 🌟",
            "Always here if you need to vent 💙",
            "You're stronger than you know! 💪",
            "Hang in there, sending positive vibes 🌟"
        ];
    }

    // 18. HELP / SUPPORT / TECHNICAL
    if (/\b(help|stuck|problem|issue|trouble|error|fix|how\s+do\s+i|how\s+to|can\s+you\s+help|need\s+help)\b/.test(t)) {
        return [
            "Of course! What do you need help with?",
            "Tell me more and I'll help you out 😊",
            "Let's solve this together! 💪",
            "I've got you! What's the issue?",
            "Walk me through it and we'll figure it out.",
            "Happy to help! What's going on?",
            "Let me look into that for you!",
            "We'll sort it out, don't worry! 🙌"
        ];
    }

    // 19. PLANS / EVENTS / MEETING
    if (/\b(plan|meet|hang\s*out|catch\s*up|party|event|trip|outing|come\s*over|wanna\s+go|shall\s+we|let'?s\s+go)\b/.test(t)) {
        return [
            "Sounds like a plan! 🎉",
            "I'm in! When and where?",
            "Let's do it! 🙌",
            "Would love to! Count me in 😄",
            "Oh yes, let's make it happen!",
            "I'm totally down for that!",
            "Yes!! Can't wait 🎉",
            "Love the idea! What's the plan?"
        ];
    }

    // 20. COMPLAINING / FRUSTRATED
    if (/\b(ugh|argh|so\s+annoying|so\s+frustrating|hate\s+this|can'?t\s+believe|this\s+is\s+(bad|terrible|awful|stupid)|pathetic)\b/.test(t) ||
        t.includes('😤') || t.includes('😡') || t.includes('🤬')
    ) {
        return [
            "Ugh, that's so frustrating! I feel you 😤",
            "That's really annoying, sorry to hear 😞",
            "Wow, that must be tough to deal with.",
            "That's honestly ridiculous 😤",
            "I'd be frustrated too! You okay?",
            "Take a deep breath, you've got this 💪",
            "That sucks, I'm sorry 😞",
            "Let me know if I can help at all!"
        ];
    }

    // 21. SHARING NEWS / EXCITED
    if (/\b(guess\s+what|you\s+won'?t\s+believe|omg|oh\s+my|no\s+way|wow|amazing|incredible|just\s+(found|heard|got|won))\b/.test(t) ||
        t.includes('🎉') || t.includes('🥳') || t.includes('😱')
    ) {
        return [
            "No way!! Tell me everything 😱",
            "Oh wow, what happened?! 🎉",
            "What?? Spill the details! 😮",
            "Omg seriously?! Tell me more! 😱",
            "That's amazing!! What's going on? 🎉",
            "Wait, what?? I need to know! 😮",
            "Wow, that's incredible! 🌟",
            "I'm all ears! What's up? 😄"
        ];
    }

    // 22. QUESTIONS (generic)
    if (t.endsWith('?') ||
        /\b(why|what|when|where|who|how|can you|will you|do you|should we|did you|have you)\b/.test(t)
    ) {
        // Try to infer topic from full context for a smarter answer
        if (ctxHas(/food|eat|lunch|dinner|hungry/)) {
            return [
                "Yes! That sounds great 😄",
                "Hmm, I'd go for something spicy! 🌶️",
                "Honestly, I could eat anything right now 😂",
                "Let's get food together sometime!",
                "Yes, I'm literally starving 😩",
                "Hard to pick, everything sounds good!",
                "What are you thinking? Give me options! 😄"
            ];
        }
        if (ctxHas(/plan|meet|trip|hang/)) {
            return [
                "Yes, I'm totally in! 🙌",
                "I'd love to! When are you thinking?",
                "Definitely, let's make it happen!",
                "Count me in! What's the plan?",
                "Sounds fun, I'm in! 🎉",
                "Yes! Can't wait to see you 😄",
                "Let me check my schedule and get back!"
            ];
        }
        return [
            "Yes, absolutely! 😊",
            "Hmm, let me think about that 🤔",
            "I'm not 100% sure, let me check.",
            "Definitely, count me in!",
            "I'll get back to you on that 😊",
            "Good question! I'll find out.",
            "Yeah, most likely! 😊",
            "I think so — let me confirm first."
        ];
    }

    // 23. SHORT EXPRESSIONS (single words / emoji-only)
    if (t.length < 15 && !t.includes(' ')) {
        if (t.includes('😊') || t.includes('🙂') || t.includes('😁')) {
            return ["😊 Right?!", "😄 Exactly!", "Love that energy! 🌟", "Same! 😄", "😊 Always!"];
        }
        return [
            "Haha, right! 😄",
            "Agreed! 👍",
            "Tell me more! 😊",
            "Oh wow! 😮",
            "Facts! 💯",
            "Lol seriously 😂",
            "Same honestly 😅"
        ];
    }

    // 24. DEFAULT FALLBACK — topic-aware
    // Look at context to pick a smart fallback
    if (ctxHas(/love|relationship|crush|dating/)) {
        return [
            "Aww, that's cute! 🥰",
            "Tell me more, I'm invested! 😄",
            "Omg, what happened?!",
            "That's so sweet! 💕",
            "And then what?? 😮",
            "Honestly goals 🥰",
            "I love this for you! 🌟"
        ];
    }
    if (ctxHas(/movie|show|series|netflix|film|watch/)) {
        return [
            "Ooh, is it good? 🎬",
            "I need to watch that too!",
            "What's it about?",
            "10/10 recommend it?",
            "I've heard great things about it!",
            "Adding it to my watchlist! 🎬",
            "Let's watch together sometime! 🍿"
        ];
    }
    if (ctxHas(/music|song|album|artist|singer|playlist/)) {
        return [
            "Ooh, good taste! 🎵",
            "That's literally on repeat for me too!",
            "Yes!! That song is 🔥",
            "Have you heard their latest? 🎵",
            "Send me the playlist! 🎧",
            "Same! That album is incredible.",
            "Great vibes! 🎵"
        ];
    }

    return [
        "Sounds good! 😊",
        "Oh nice, tell me more! 😄",
        "Interesting! What happened?",
        "I see, that makes sense 👍",
        "Could you tell me more about that?",
        "Oh really? Go on... 😮",
        "For sure! 😊",
        "Got it! What else? 😄"
    ];
}

// ── Biometric Face ID Auth State & Logic ──
let faceScanVideoEl   = null;
let faceScanCanvasEl  = null;
let faceScanStatusEl  = null;
let faceScanDetailEl  = null;
let faceScanStream    = null;
let faceScanActive    = false;
let faceScanTimerId   = null;   // setTimeout-based loop
let faceScanAnimationId = null; // rAF overlay draw loop

let faceScanLivenessProgress = 0;
let faceScanLivenessDisplayProgress = 0;
let faceScanLivenessVerified = false;
let faceScanIsSettings  = false;
let faceScanIsReScan    = false;
let faceScanDemoRunning = false;
let faceScanLastFrameData = null; // Uint8Array for motion tracking

// face-api.js state
let faceModelsLoaded  = false;
let faceModelsLoading = false;
let faceSsdLoaded     = false;
let faceSsdLoading    = false;
let faceNoFaceCount   = 0;          // consecutive frames without a face
let facePrevLandmarks = null;        // previous frame landmarks for liveness
let faceMotionSum     = 0;           // accumulated motion score
let faceCapturedDescriptor = null;   // Float32Array(128) for current scan
let _descriptorSamples = [];          // multi-frame samples collected during scan for consensus centroid
let _descriptorSampleWeights = [];    // quality weight per collected sample

// L2-normalize any 128-dim descriptor (returns Float32Array or null)
function normalizeDescriptor(desc) {
    if (!desc || desc.length !== 128) return null;
    const out = new Float32Array(128);
    let normSq = 0;
    for (let i = 0; i < 128; i++) {
        const v = Number(desc[i]);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
        normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm <= 1e-8) return null;
    for (let i = 0; i < 128; i++) out[i] /= norm;
    return out;
}

// Compute L2-normalized weighted mean centroid vector from sampled face descriptors
function computeCentroidDescriptor(samples, weights = null) {
    if (!samples || samples.length === 0) return null;
    if (samples.length === 1) return normalizeDescriptor(samples[0]);

    // Filter out single outlier spike when >= 3 samples exist
    let activeSamples = samples.map((s, idx) => ({
        vec: normalizeDescriptor(s),
        w: (weights && typeof weights[idx] === 'number' && weights[idx] > 0) ? weights[idx] : 1
    })).filter(item => !!item.vec);

    if (activeSamples.length === 0) return null;
    if (activeSamples.length === 1) return activeSamples[0].vec;

    if (activeSamples.length >= 3) {
        let worstIdx = -1;
        let worstMeanDist = 0;
        for (let i = 0; i < activeSamples.length; i++) {
            let sumD = 0;
            for (let j = 0; j < activeSamples.length; j++) {
                if (i !== j) sumD += faceapi.euclideanDistance(activeSamples[i].vec, activeSamples[j].vec);
            }
            const avgD = sumD / (activeSamples.length - 1);
            if (avgD > worstMeanDist) {
                worstMeanDist = avgD;
                worstIdx = i;
            }
        }
        // Only trim an erratic frame if it sits noticeably far from the consensus cluster
        if (worstIdx !== -1 && worstMeanDist > 0.34) {
            activeSamples.splice(worstIdx, 1);
        }
    }

    const centroid = new Float32Array(128);
    let weightSum = 0;
    for (const item of activeSamples) {
        for (let i = 0; i < 128; i++) centroid[i] += item.vec[i] * item.w;
        weightSum += item.w;
    }
    if (weightSum > 0) {
        for (let i = 0; i < 128; i++) centroid[i] /= weightSum;
    }
    return normalizeDescriptor(centroid);
}

const FACE_MODEL_URL             = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model';
const FACE_MODEL_FALLBACK_URL    = 'https://unpkg.com/@vladmandic/face-api/model';
const FACE_MATCH_DIST            = 0.455; // calibrated for ROI-aligned + flip-TTA 128-d vectors across head angles & expressions
const FACE_MARGIN_MATCH_DIST     = 0.478; // extended boundary when clearly separated from next nearest user
const FACE_MARGIN_MIN_GAP        = 0.09;  // minimum gap to 2nd closest user for extended match
const FACE_MAX_EXEMPLARS         = 10;    // max stored pose/angle/expression exemplars per user
const FACE_EXEMPLAR_COHESION_MAX = 0.50;  // sanity guard against corrupted / cross-person exemplars
const FACE_EXEMPLAR_DUP_DIST     = 0.11;  // minimum distance before saving a new distinct pose exemplar
const FACE_NO_FACE_MAX           = 26;    // forgiving miss count so users can adjust angle/light smoothly
const FACE_LIVENESS_NEEDED       = 8;
const FACE_DETECT_SIZE           = 224;   // letterboxed full-frame tiny detect size (catches tilted/off-center faces fast)
const FACE_ROI_SIZE_MOBILE       = 256;   // crisp zoomed face crop on mobile
const FACE_ROI_SIZE_DESKTOP      = 320;   // crisp zoomed face crop on PC

// Safe localStorage setter that evicts stale user avatar images if mobile 5MB quota is exceeded
function _safeLocalSet(key, value) {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (e) {
        try {
            // Prune cached base64 avatar pics in piktalk_users to free quota while keeping biometric descriptors
            const raw = localStorage.getItem('piktalk_users');
            if (raw) {
                const list = JSON.parse(raw);
                if (Array.isArray(list)) {
                    list.forEach(u => { if (u) u.profilePic = null; });
                    localStorage.setItem('piktalk_users', JSON.stringify(list));
                }
            }
            localStorage.setItem(key, value);
            return true;
        } catch (e2) {
            console.warn('[Storage] localStorage write skipped (quota):', key);
            return false;
        }
    }
}

// ── Lazy on-demand loader for face-api.js neural network library ──
let _faceApiScriptLoading = null;
let _modelsWarmupPromise = null;
function _loadScriptWithTimeout(src, timeoutMs = 8000) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
        const s = document.createElement('script');
        s.src = src;
        s.async = true;
        const timer = setTimeout(() => finish(typeof faceapi !== 'undefined' && !!faceapi.nets), timeoutMs);
        s.onload = () => finish(typeof faceapi !== 'undefined' && !!faceapi.nets);
        s.onerror = () => finish(false);
        document.head.appendChild(s);
    });
}

async function ensureFaceApiLoaded() {
    if (typeof faceapi !== 'undefined' && faceapi.nets) return true;
    if (_faceApiScriptLoading) return _faceApiScriptLoading;

    _faceApiScriptLoading = (async () => {
        const existing = document.querySelector('script[src*="face-api"]');
        if (existing) {
            // Wait up to 4.5s for the initial deferred script — never hang forever if it already failed silently!
            const waited = await new Promise((resolve) => {
                if (typeof faceapi !== 'undefined' && faceapi.nets) return resolve(true);
                let done = false;
                const finish = (ok) => { if (!done) { done = true; clearTimeout(t); resolve(ok); } };
                const t = setTimeout(() => finish(typeof faceapi !== 'undefined' && !!faceapi.nets), 4500);
                existing.addEventListener('load', () => finish(true), { once: true });
                existing.addEventListener('error', () => finish(false), { once: true });
            });
            if (waited && typeof faceapi !== 'undefined' && faceapi.nets) return true;
        }
        if (await _loadScriptWithTimeout('https://cdn.jsdelivr.net/npm/@vladmandic/face-api/dist/face-api.js', 7000)) return true;
        if (await _loadScriptWithTimeout('https://unpkg.com/@vladmandic/face-api/dist/face-api.js', 7000)) return true;
        return typeof faceapi !== 'undefined' && !!faceapi.nets;
    })();

    const ok = await _faceApiScriptLoading;
    if (!ok) _faceApiScriptLoading = null;
    return ok;
}

// ── Background loader for SsdMobilenetv1 (much stronger yaw/pitch/tilt/expression robustness) ──
async function _loadSsdMobilenetBackground(preferredUri) {
    if (faceSsdLoaded || faceSsdLoading) return;
    if (typeof faceapi === 'undefined' || !faceapi.nets || !faceapi.nets.ssdMobilenetv1) return;
    faceSsdLoading = true;
    const uris = preferredUri === FACE_MODEL_FALLBACK_URL
        ? [FACE_MODEL_FALLBACK_URL, FACE_MODEL_URL]
        : [FACE_MODEL_URL, FACE_MODEL_FALLBACK_URL];
    for (const uri of uris) {
        try {
            await Promise.race([
                faceapi.nets.ssdMobilenetv1.loadFromUri(uri),
                new Promise((_, rej) => setTimeout(() => rej(new Error('SSD model load timeout')), 15000))
            ]);
            faceSsdLoaded = true;
            console.log('[FaceID] High-accuracy SsdMobilenetv1 ready ✓');
            break;
        } catch (e) {
            console.warn('[FaceID] SSD background load fallback:', e.message || e);
        }
    }
    faceSsdLoading = false;
}

// ── Load face-api.js neural network models on demand ──
let _modelUseFallbackCdn = false;
async function loadFaceModels() {
    if (faceModelsLoaded || faceModelsLoading) {
        if (faceModelsLoaded && !faceSsdLoaded && !faceSsdLoading) {
            _loadSsdMobilenetBackground(_modelUseFallbackCdn ? FACE_MODEL_FALLBACK_URL : FACE_MODEL_URL);
        }
        return;
    }
    faceModelsLoading = true;

    if (typeof faceapi === 'undefined' || !faceapi.nets) {
        const ok = await ensureFaceApiLoaded();
        if (!ok || typeof faceapi === 'undefined' || !faceapi.nets) {
            faceModelsLoading = false;
            setTimeout(loadFaceModels, 1200);
            return;
        }
    }

    // Balanced WebGL config: reuse textures cleanly inside frames while reclaiming above 32MB on mobile
    if (faceapi.tf && typeof faceapi.tf.env === 'function') {
        try {
            const isMobile = _isMobileUA();
            faceapi.tf.env().set('WEBGL_PACK', true);
            faceapi.tf.env().set('WEBGL_LAZILY_UNPACK_FLOAT_TEXTURES', true);
            faceapi.tf.env().set('WEBGL_CPU_FORWARD', false);
            faceapi.tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', isMobile ? 32 * 1024 * 1024 : 128 * 1024 * 1024);
        } catch(e) {}
    }

    const baseUri = _modelUseFallbackCdn ? FACE_MODEL_FALLBACK_URL : FACE_MODEL_URL;
    try {
        await Promise.race([
            Promise.all([
                faceapi.nets.tinyFaceDetector.loadFromUri(baseUri),
                faceapi.nets.faceLandmark68Net.loadFromUri(baseUri),
                faceapi.nets.faceRecognitionNet.loadFromUri(baseUri)
            ]),
            new Promise((_, rej) => setTimeout(() => rej(new Error('Model load timeout')), 12000))
        ]);
        faceModelsLoaded = true;
        console.log('[FaceID] Models loaded ✓');

        // Start SsdMobilenetv1 download in background so mobile/PC upgrades to high-accuracy multi-angle detection seamlessly
        _loadSsdMobilenetBackground(baseUri);

        // Pre-warm shaders cleanly once with a 2.5s timeout so warmup can never block detection
        if (!_modelsWarmupPromise) {
            _modelsWarmupPromise = Promise.race([
                (async () => {
                    try {
                        const dummy = document.createElement('canvas');
                        dummy.width = FACE_DETECT_SIZE;
                        dummy.height = FACE_DETECT_SIZE;
                        const dummyOpts = new faceapi.TinyFaceDetectorOptions({ inputSize: FACE_DETECT_SIZE, scoreThreshold: 0.5 });
                        await faceapi.detectSingleFace(dummy, dummyOpts);
                    } catch(w) {}
                })(),
                new Promise(res => setTimeout(res, 2500))
            ]);
        }
    } catch (e) {
        console.warn('[FaceID] Model load error, toggling CDN and retrying:', e);
        _modelUseFallbackCdn = !_modelUseFallbackCdn;
        faceModelsLoading = false;
        setTimeout(loadFaceModels, 800);
        return;
    }
    faceModelsLoading = false;
}

// Reusable 2D canvases for full-frame letterboxing and high-res padded ROI extraction (zero GC churn)
let _downscaleCanvas = null;
let _downscaleCtx = null;
let _roiCanvas = null;
let _roiCtx = null;
let _flipRoiCanvas = null;
let _flipRoiCtx = null;

function _ensureCanvasBuffer(kind, targetSize) {
    if (kind === 'detect') {
        if (!_downscaleCanvas) {
            _downscaleCanvas = document.createElement('canvas');
            _downscaleCtx = _downscaleCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (_downscaleCanvas.width !== targetSize || _downscaleCanvas.height !== targetSize) {
            _downscaleCanvas.width = targetSize;
            _downscaleCanvas.height = targetSize;
        }
        return { canvas: _downscaleCanvas, ctx: _downscaleCtx };
    }
    if (kind === 'flipRoi') {
        if (!_flipRoiCanvas) {
            _flipRoiCanvas = document.createElement('canvas');
            _flipRoiCtx = _flipRoiCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (_flipRoiCanvas.width !== targetSize || _flipRoiCanvas.height !== targetSize) {
            _flipRoiCanvas.width = targetSize;
            _flipRoiCanvas.height = targetSize;
        }
        return { canvas: _flipRoiCanvas, ctx: _flipRoiCtx };
    }
    if (!_roiCanvas) {
        _roiCanvas = document.createElement('canvas');
        _roiCtx = _roiCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (_roiCanvas.width !== targetSize || _roiCanvas.height !== targetSize) {
        _roiCanvas.width = targetSize;
        _roiCanvas.height = targetSize;
    }
    return { canvas: _roiCanvas, ctx: _roiCtx };
}

// Letterbox the FULL video frame inside a square canvas so off-center, tilted, or low/high-angle faces are never clipped
function getLetterboxedDetectionCanvas(video, targetSize = FACE_DETECT_SIZE) {
    if (!video || video.readyState < 2) return null;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0) return null;

    const { canvas, ctx } = _ensureCanvasBuffer('detect', targetSize);
    const scale = targetSize / Math.max(vw, vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const dx = (targetSize - dw) / 2;
    const dy = (targetSize - dh) / 2;

    try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, targetSize, targetSize);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(video, 0, 0, vw, vh, dx, dy, dw, dh);
        return { canvas, scale, dx, dy, vw, vh, targetSize };
    } catch(e) {
        return null;
    }
}

// Backward-compatible square helper (used as fallback thumbnail source if needed)
function getDownscaledDetectionCanvas(video, targetSize = FACE_DETECT_SIZE) {
    const info = getLetterboxedDetectionCanvas(video, targetSize);
    return info ? info.canvas : null;
}

// Crop raw full-resolution video pixels with 1.85x padding around detected face box onto crisp ROI canvas
function getFaceRoiCropCanvas(video, detBox, mapMeta, outSize, flipX = false) {
    if (!video || !detBox || !mapMeta || !mapMeta.scale) return null;
    const { vw, vh, scale, dx: mapDx, dy: mapDy } = mapMeta;
    const vx = (detBox.x - mapDx) / scale;
    const vy = (detBox.y - mapDy) / scale;
    const vBoxW = detBox.width / scale;
    const vBoxH = detBox.height / scale;
    if (vBoxW <= 8 || vBoxH <= 8) return null;

    const cx = vx + vBoxW * 0.5;
    const cy = vy + vBoxH * 0.48;
    const side = Math.max(vBoxW, vBoxH) * 1.85;
    const sx = cx - side / 2;
    const sy = cy - side / 2;

    // Clamp source coordinates safely inside video dimensions for WebKit/iOS Safari compatibility
    const clampSx = Math.max(0, sx);
    const clampSy = Math.max(0, sy);
    const clampEx = Math.min(vw, sx + side);
    const clampEy = Math.min(vh, sy + side);
    const clampW = clampEx - clampSx;
    const clampH = clampEy - clampSy;
    if (clampW <= 8 || clampH <= 8) return null;

    const ratio = outSize / side;
    const destX = (clampSx - sx) * ratio;
    const destY = (clampSy - sy) * ratio;
    const destW = clampW * ratio;
    const destH = clampH * ratio;

    const { canvas, ctx } = _ensureCanvasBuffer(flipX ? 'flipRoi' : 'roi', outSize);
    try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, outSize, outSize);
        if (flipX) {
            ctx.translate(outSize, 0);
            ctx.scale(-1, 1);
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(video, clampSx, clampSy, clampW, clampH, destX, destY, destW, destH);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        return canvas;
    } catch (e) {
        return null;
    }
}

// Sanity check 68 facial landmarks and compute frame quality score (0.1 - 1.0)
function _computeLandmarkQuality(det, canvasSize) {
    if (!det || !det.detection || !det.landmarks) return { valid: false, quality: 0, reason: 'no_face' };
    const box = det.detection.box;
    const score = typeof det.detection.score === 'number' ? det.detection.score : 0;
    if (score < 0.28) return { valid: false, quality: 0, reason: 'low_confidence' };
    if (!box || box.width < canvasSize * 0.16 || box.height < canvasSize * 0.16) {
        return { valid: false, quality: 0, reason: 'too_far' };
    }

    const pts = det.landmarks.positions;
    if (!pts || pts.length < 68) return { valid: true, quality: score };

    // Left eye (36-41), Right eye (42-47)
    let lx = 0, ly = 0, rx = 0, ry = 0;
    for (let i = 36; i <= 41; i++) { lx += pts[i].x; ly += pts[i].y; }
    for (let i = 42; i <= 47; i++) { rx += pts[i].x; ry += pts[i].y; }
    lx /= 6; ly /= 6; rx /= 6; ry /= 6;

    const eyeDist = Math.hypot(rx - lx, ry - ly);
    if (eyeDist < box.width * 0.14) {
        return { valid: false, quality: 0, reason: 'bad_landmarks' };
    }

    // Balance quality: detector confidence * face resolution clarity * eye-span stability (still generous for head turns!)
    const sizeFactor = Math.min(1, box.width / (canvasSize * 0.45));
    const eyeSpanFactor = Math.min(1, eyeDist / (box.width * 0.36));
    const quality = Math.max(0.25, Math.min(1, score * 0.55 + sizeFactor * 0.25 + eyeSpanFactor * 0.20));
    return { valid: true, quality, reason: 'ok' };
}

function _getSsdOpts(minConf = 0.42) {
    if (faceSsdLoaded && typeof faceapi.SsdMobilenetv1Options === 'function') {
        return new faceapi.SsdMobilenetv1Options({ minConfidence: minConf, maxResults: 1 });
    }
    return null;
}

// Fast tracker on full letterboxed frame (falls back to SSD when user is at strong angle/tilt)
async function detectFaceFast(video) {
    if (!faceModelsLoaded || !video || video.readyState < 2) return null;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0) return null;

    try {
        const meta = getLetterboxedDetectionCanvas(video, FACE_DETECT_SIZE);
        if (!meta) return null;
        const tinyOpts = new faceapi.TinyFaceDetectorOptions({ inputSize: FACE_DETECT_SIZE, scoreThreshold: 0.26 });
        let det = await faceapi.detectSingleFace(meta.canvas, tinyOpts);
        if (!det) {
            const ssdOpts = _getSsdOpts(0.38);
            if (ssdOpts) {
                det = await faceapi.detectSingleFace(meta.canvas, ssdOpts);
            }
        }
        return det || null;
    } catch (e) {
        return null;
    }
}

// High-accuracy two-stage ROI-zoomed descriptor extractor with optional horizontal-flip TTA averaging
async function extractFaceDescriptor(video, options = {}) {
    if (!faceModelsLoaded || !video || video.readyState < 2) return null;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0) return null;

    const isMobile = _isMobileUA() || window.innerWidth <= 768;
    const locateSize = isMobile ? 320 : 416;
    const roiSize = isMobile ? FACE_ROI_SIZE_MOBILE : FACE_ROI_SIZE_DESKTOP;
    const useTta = options.withTta !== undefined ? !!options.withTta : !isMobile;

    try {
        // Stage 1: Locate face box on full letterboxed frame (prefers SSD MobileNet when loaded)
        const meta = getLetterboxedDetectionCanvas(video, locateSize);
        if (!meta) return null;

        let stage1Det = null;
        const ssdStage1 = _getSsdOpts(0.40);
        if (ssdStage1) {
            stage1Det = await faceapi.detectSingleFace(meta.canvas, ssdStage1);
        }
        if (!stage1Det) {
            const tinyStage1 = new faceapi.TinyFaceDetectorOptions({ inputSize: locateSize, scoreThreshold: 0.26 });
            stage1Det = await faceapi.detectSingleFace(meta.canvas, tinyStage1);
        }
        if (!stage1Det) {
            const tinyWide = new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.22 });
            stage1Det = await faceapi.detectSingleFace(meta.canvas, tinyWide);
        }
        if (!stage1Det || !stage1Det.box) return null;

        if (stage1Det.box.width < locateSize * 0.12) {
            return { reason: 'too_far', descriptor: null };
        }

        // Stage 2: Extract crisp zoomed ROI crop around face from full-resolution video for precision 68-landmark alignment
        const roiCanvas = getFaceRoiCropCanvas(video, stage1Det.box, meta, roiSize, false);
        const targetCanvas = roiCanvas || meta.canvas;
        const targetDim = roiCanvas ? roiSize : locateSize;

        const ssdStage2 = _getSsdOpts(0.42);
        const tinyStage2 = new faceapi.TinyFaceDetectorOptions({ inputSize: targetDim, scoreThreshold: 0.28 });

        let roiDet = null;
        if (ssdStage2) {
            roiDet = await faceapi.detectSingleFace(targetCanvas, ssdStage2).withFaceLandmarks().withFaceDescriptor();
        }
        if (!roiDet || !roiDet.descriptor) {
            roiDet = await faceapi.detectSingleFace(targetCanvas, tinyStage2).withFaceLandmarks().withFaceDescriptor();
        }
        if (!roiDet || !roiDet.descriptor) {
            return { reason: 'align_retry', descriptor: null };
        }

        const qCheck = _computeLandmarkQuality(roiDet, targetDim);
        if (!qCheck.valid) {
            return { reason: qCheck.reason, descriptor: null };
        }

        const d1 = normalizeDescriptor(roiDet.descriptor);
        if (!d1) return null;

        let finalDesc = d1;

        // Horizontal-flip Test-Time Augmentation (TTA): cancels head yaw asymmetry & camera mirroring differences
        if (useTta && roiCanvas) {
            try {
                const flipCanvas = getFaceRoiCropCanvas(video, stage1Det.box, meta, roiSize, true);
                if (flipCanvas) {
                    const flipOpts = ssdStage2 || tinyStage2;
                    let flipDet = await faceapi.detectSingleFace(flipCanvas, flipOpts).withFaceLandmarks().withFaceDescriptor();
                    if ((!flipDet || !flipDet.descriptor) && ssdStage2) {
                        flipDet = await faceapi.detectSingleFace(flipCanvas, tinyStage2).withFaceLandmarks().withFaceDescriptor();
                    }
                    if (flipDet && flipDet.descriptor) {
                        const d2 = normalizeDescriptor(flipDet.descriptor);
                        if (d2 && faceapi.euclideanDistance(d1, d2) < 0.36) {
                            const avg = new Float32Array(128);
                            for (let i = 0; i < 128; i++) avg[i] = d1[i] + d2[i];
                            const blended = normalizeDescriptor(avg);
                            if (blended) finalDesc = blended;
                        }
                    }
                }
            } catch(ttaErr) {}
        }

        return {
            detection: roiDet.detection,
            landmarks: roiDet.landmarks,
            descriptor: finalDesc,
            quality: qCheck.quality || 0.8,
            reason: 'ok'
        };
    } catch (e) {
        return null;
    }
}

// Backward compatibility helper
async function detectFaceNN(video) {
    return extractFaceDescriptor(video);
}

// Measure movement between two sets of face landmarks (for liveness)
function landmarkMotion(prev, curr) {
    if (!prev || !curr) return 0;
    const pts  = curr.positions;
    const ppts = prev.positions;
    if (!pts || pts.length !== ppts.length) return 0;
    let sum = 0;
    for (let i = 0; i < pts.length; i++) {
        sum += Math.abs(pts[i].x - ppts[i].x) + Math.abs(pts[i].y - ppts[i].y);
    }
    return sum / pts.length;
}

// Get list of all registered users with normalized multi-pose galleries
function getRegisteredUsers() {
    try {
        const raw = localStorage.getItem('piktalk_users');
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        let modified = false;
        const validUsers = parsed.filter(u => u && u.faceUserId && Array.isArray(u.descriptor) && u.descriptor.length === 128);

        for (const u of validUsers) {
            if (Array.isArray(u.descriptors) && u.descriptors.length > 0) {
                const primary = normalizeDescriptor(u.descriptors[0]);
                const cleanList = primary ? [Array.from(primary)] : [];
                for (let i = 1; i < u.descriptors.length; i++) {
                    const vec = normalizeDescriptor(u.descriptors[i]);
                    if (vec && primary) {
                        const dist = faceapi.euclideanDistance(primary, vec);
                        if (dist < FACE_EXEMPLAR_COHESION_MAX) {
                            cleanList.push(Array.from(vec));
                        } else {
                            modified = true;
                            console.warn(`[FaceID] Purged invalid outlier exemplar from user "${u.nickname}" (dist: ${dist.toFixed(4)})`);
                        }
                    } else if (vec) {
                        cleanList.push(Array.from(vec));
                    } else {
                        modified = true;
                    }
                }
                if (cleanList.length !== u.descriptors.length) {
                    u.descriptors = cleanList;
                    const centroid = computeCentroidDescriptor(cleanList);
                    if (centroid) u.descriptor = Array.from(centroid);
                }
            }
        }
        if (modified) {
            _safeLocalSet('piktalk_users', JSON.stringify(validUsers));
        }
        return validUsers;
    } catch(e) {
        return [];
    }
}

// Compute composite score for a user's multi-pose gallery against one or more query descriptors
function _scoreLocalUserGallery(userObj, queryDescs) {
    const gallery = [];
    if (Array.isArray(userObj.descriptors)) {
        for (const d of userObj.descriptors) {
            const n = normalizeDescriptor(d);
            if (n) gallery.push(n);
        }
    }
    const centroid = normalizeDescriptor(userObj.descriptor);
    if (gallery.length === 0 && centroid) gallery.push(centroid);
    if (gallery.length === 0) return Infinity;

    let bestScore = Infinity;
    for (const q of queryDescs) {
        let min1 = Infinity;
        let min2 = Infinity;
        for (const ex of gallery) {
            const dist = faceapi.euclideanDistance(ex, q);
            if (dist < min1) {
                min2 = min1;
                min1 = dist;
            } else if (dist < min2) {
                min2 = dist;
            }
        }
        const cDist = centroid ? faceapi.euclideanDistance(centroid, q) : min1;
        let score = min1;
        if (gallery.length >= 2 && Number.isFinite(min2)) {
            const support = Math.min((min1 + min2) / 2, cDist);
            score = min1 * 0.72 + support * 0.28;
        }
        if (score < bestScore) bestScore = score;
    }
    return bestScore;
}

// Find matching user with distance + confidence metadata
function findMatchingUserDetailed(desc, opts = {}) {
    const queryDescs = [];
    const normMain = normalizeDescriptor(desc);
    if (normMain) queryDescs.push(normMain);
    if (Array.isArray(opts.queries)) {
        for (const q of opts.queries) {
            const n = normalizeDescriptor(q);
            if (n) queryDescs.push(n);
        }
    }
    if (queryDescs.length === 0) return null;

    const users = getRegisteredUsers();
    let bestMatch = null;
    let bestDist = Infinity;
    let secondBestDist = Infinity;
    let candidateCount = 0;

    for (const u of users) {
        if (u && u.descriptor && u.nickname && typeof u.nickname === 'string' && u.nickname.trim()) {
            candidateCount++;
            const scoreDist = _scoreLocalUserGallery(u, queryDescs);
            console.log(`[FaceID] Comparing against "${u.nickname}". Score: ${scoreDist.toFixed(4)} (Limit: ${FACE_MATCH_DIST})`);
            if (scoreDist < bestDist) {
                secondBestDist = bestDist;
                bestDist = scoreDist;
                bestMatch = u;
            } else if (scoreDist < secondBestDist) {
                secondBestDist = scoreDist;
            }
        }
    }

    const clearMargin = (candidateCount >= 2 && (secondBestDist - bestDist) >= FACE_MARGIN_MIN_GAP);
    const accepted = bestMatch && (
        bestDist < FACE_MATCH_DIST ||
        (clearMargin && bestDist < FACE_MARGIN_MATCH_DIST)
    );
    if (!accepted) return null;

    const confidentForLearning = bestDist < 0.43 || clearMargin || candidateCount === 1;
    return { user: bestMatch, distance: bestDist, confidentForLearning };
}

// Find matching user for a descriptor — checks registered users list only
function findMatchingUser(desc, opts = {}) {
    const res = findMatchingUserDetailed(desc, opts);
    return res ? res.user : null;
}

// Save/update a user in local database (supports single descriptor or array of pose exemplars)
function saveUserInDatabase(faceUserId, descriptorOrList, nickname, profilePic) {
    const users = getRegisteredUsers();
    let idx = users.findIndex(u => u.faceUserId === faceUserId);

    const incomingRaw = [];
    if (Array.isArray(descriptorOrList) && Array.isArray(descriptorOrList[0])) {
        descriptorOrList.forEach(item => {
            const n = normalizeDescriptor(item);
            if (n) incomingRaw.push(Array.from(n));
        });
    } else if (descriptorOrList) {
        const n = normalizeDescriptor(descriptorOrList);
        if (n) incomingRaw.push(Array.from(n));
    }

    let descriptorArray = incomingRaw[0] || null;
    if (!descriptorArray && idx !== -1) {
        descriptorArray = users[idx].descriptor;
    }

    let userNickname = nickname !== undefined ? nickname : '';
    if (userNickname === '' && idx !== -1) {
        userNickname = users[idx].nickname;
    }

    let userProfilePic = profilePic !== undefined ? profilePic : null;
    if (userProfilePic === null && idx !== -1) {
        userProfilePic = users[idx].profilePic;
    }

    let descriptorsList = (idx !== -1 && Array.isArray(users[idx].descriptors)) ? users[idx].descriptors.slice() : [];
    for (const cand of incomingRaw) {
        const candVec = normalizeDescriptor(cand);
        if (!candVec) continue;
        if (descriptorsList.length === 0) {
            descriptorsList.push(Array.from(candVec));
            continue;
        }
        const primary = normalizeDescriptor(descriptorsList[0]);
        if (primary && faceapi.euclideanDistance(primary, candVec) >= FACE_EXEMPLAR_COHESION_MAX) {
            continue; // protect anchor against unrelated outliers
        }
        const isDuplicate = descriptorsList.some(d => {
            const ex = normalizeDescriptor(d);
            return ex ? faceapi.euclideanDistance(ex, candVec) < FACE_EXEMPLAR_DUP_DIST : false;
        });
        if (!isDuplicate) {
            descriptorsList.push(Array.from(candVec));
            if (descriptorsList.length > FACE_MAX_EXEMPLARS) {
                // Always preserve anchor [0], rotate oldest non-anchor pose
                descriptorsList.splice(1, 1);
            }
        }
    }

    const centroidDesc = descriptorsList.length > 0 ? computeCentroidDescriptor(descriptorsList) : null;
    const finalDescriptor = centroidDesc ? Array.from(centroidDesc) : descriptorArray;

    const userObj = {
        faceUserId,
        descriptor: finalDescriptor,
        descriptors: descriptorsList.length > 0 ? descriptorsList : (descriptorArray ? [descriptorArray] : []),
        nickname: userNickname,
        profilePic: userProfilePic
    };

    if (idx !== -1) {
        users[idx] = userObj;
    } else {
        users.push(userObj);
    }
    _safeLocalSet('piktalk_users', JSON.stringify(users));
}

// Save 128-dim face descriptor to database
function saveFaceDescriptor(descriptor) {
    const faceUserId = localStorage.getItem('piktalk_face_userid');
    if (faceUserId) {
        saveUserInDatabase(faceUserId, descriptor);
    }
    _safeLocalSet('piktalk_face_descriptor', JSON.stringify(Array.from(descriptor)));
    _safeLocalSet('piktalk_face_signature', JSON.stringify([1]));
}

// Load saved descriptor from database
function loadFaceDescriptor() {
    const faceUserId = localStorage.getItem('piktalk_face_userid');
    if (faceUserId) {
        const users = getRegisteredUsers();
        const u = users.find(x => x.faceUserId === faceUserId);
        if (u && u.descriptor) {
            return new Float32Array(u.descriptor);
        }
    }
    const raw = localStorage.getItem('piktalk_face_descriptor');
    if (!raw) return null;
    try { return new Float32Array(JSON.parse(raw)); } catch (e) { return null; }
}

// Compare new descriptor against stored one; returns true if same person
function faceDescriptorMatch(newDesc) {
    const stored = loadFaceDescriptor();
    if (!stored) return false;
    const dist = faceapi.euclideanDistance(stored, newDesc);
    console.log('[FaceID] distance:', dist.toFixed(4));
    return dist < FACE_MATCH_DIST;
}

// Extract a normalized 32x32 grayscale array from video/canvas
function extractFaceSignature(video, width = 32, height = 32) {
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = width;
    tempCanvas.height = height;
    const tempCtx = tempCanvas.getContext('2d');
    
    // Crop center 60% square of video (where face is placed)
    const size = Math.min(video.videoWidth, video.videoHeight || 300) || 300;
    const sx = ((video.videoWidth || 300) - size) / 2 + size * 0.2;
    const sy = ((video.videoHeight || 300) - size) / 2 + size * 0.2;
    const sWidth = size * 0.6;
    const sHeight = size * 0.6;
    
    try {
        tempCtx.drawImage(video, sx, sy, sWidth, sHeight, 0, 0, width, height);
    } catch(e) {
        // Fallback if drawImage fails
        tempCtx.fillStyle = '#000';
        tempCtx.fillRect(0, 0, width, height);
    }
    
    const imgData = tempCtx.getImageData(0, 0, width, height);
    const pixels = imgData.data;
    
    const grayscale = new Float32Array(width * height);
    let min = 255;
    let max = 0;
    
    for (let i = 0; i < pixels.length; i += 4) {
        const val = rgbToGrayscale(pixels[i], pixels[i+1], pixels[i+2]);
        grayscale[i/4] = val;
        if (val < min) min = val;
        if (val > max) max = val;
    }
    
    // Normalize pixel values to [0, 1] to reduce lighting variations
    const range = max - min || 1;
    for (let i = 0; i < grayscale.length; i++) {
        grayscale[i] = (grayscale[i] - min) / range;
    }
    
    return Array.from(grayscale);
}

// Helper: rgb to grayscale
function rgbToGrayscale(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Persistent canvas reused every frame for liveness diff — avoids GC pressure
let _livenessCanvas = null;
let _livenessCtx = null;

// Helper to check for frozen stream/static image and track motion/liveness
function processLivenessFrame(video) {
    const size = 64;
    if (!_livenessCanvas) {
        _livenessCanvas = document.createElement('canvas');
        _livenessCanvas.width = size;
        _livenessCanvas.height = size;
        _livenessCtx = _livenessCanvas.getContext('2d', { willReadFrequently: true });
    }
    
    // Grab center area
    const vSize = Math.min(video.videoWidth, video.videoHeight || 300) || 300;
    const sx = ((video.videoWidth || 300) - vSize) / 2 + vSize * 0.25;
    const sy = ((video.videoHeight || 300) - vSize) / 2 + vSize * 0.25;
    const sSize = vSize * 0.5;
    
    try {
        _livenessCtx.drawImage(video, sx, sy, sSize, sSize, 0, 0, size, size);
    } catch(e) {
        return { isLive: false, diff: 0 };
    }
    
    const imgData = _livenessCtx.getImageData(0, 0, size, size).data;
    
    const currentFrame = new Uint8Array(size * size);
    for (let i = 0; i < imgData.length; i += 4) {
        currentFrame[i/4] = rgbToGrayscale(imgData[i], imgData[i+1], imgData[i+2]);
    }
    
    let isLive = false;
    let diff = 0;
    
    if (faceScanLastFrameData) {
        let absoluteDiffSum = 0;
        for (let i = 0; i < currentFrame.length; i++) {
            absoluteDiffSum += Math.abs(currentFrame[i] - faceScanLastFrameData[i]);
        }
        // Mean absolute frame difference
        diff = absoluteDiffSum / currentFrame.length;
        
        // Motion thresholds:
        // diff === 0 -> frozen video
        // diff > 0.1 -> normal human movement
        if (diff > 12) {
            // Camera moving too much
            isLive = false;
        } else if (diff > 0.1) {
            isLive = true;
        }
    }
    
    faceScanLastFrameData = currentFrame;
    return { isLive, diff };
}

let faceScanIsProcessing = false;
let _descriptorExtracting = false; // guard: prevent parallel descriptor extraction calls
let _lastOverlayTick = 0;
let _lastOverlayPct  = -1;

// ── rAF overlay draw loop (frame-rate independent, zero-shadowBlur mobile-fast rendering) ──
function runFaceScanOverlay(ts) {
    if (!faceScanActive) return;
    const video  = faceScanVideoEl;
    const canvas = faceScanCanvasEl;
    const ctx    = canvas ? canvas.getContext('2d') : null;

    const now = ts || performance.now();
    const dt  = _lastOverlayTick ? Math.min(0.05, Math.max(0.004, (now - _lastOverlayTick) / 1000)) : 0.016;
    _lastOverlayTick = now;

    const isCameraStreaming = video && video.readyState >= 2;

    // Frame-rate-independent progress (% per second) so 60Hz and 120Hz iPhones advance smoothly
    if (isCameraStreaming && !faceScanLivenessVerified) {
        const pctPerSec = (faceScanIsReScan || faceScanIsSettings) ? 85 : 95;
        const cap = faceCapturedDescriptor ? 100 : 90; // Wait cleanly at 90% until 128-dim descriptor is ready
        if (faceScanFaceInFrame) {
            faceScanLivenessDisplayProgress = Math.min(cap, faceScanLivenessDisplayProgress + pctPerSec * dt);
        } else if (faceScanLivenessDisplayProgress < 18) {
            faceScanLivenessDisplayProgress = Math.min(18, faceScanLivenessDisplayProgress + 35 * dt);
        }
    } else if (!faceScanFaceInFrame && !faceScanLivenessVerified && faceScanLivenessDisplayProgress > 0) {
        faceScanLivenessDisplayProgress = Math.max(0, faceScanLivenessDisplayProgress - 25 * dt);
    }

    if (canvas && ctx && isCameraStreaming) {
        if (canvas.width !== 200 || canvas.height !== 200) {
            canvas.width  = 200;
            canvas.height = 200;
        }
        ctx.clearRect(0, 0, 200, 200);

        const pct = faceScanLivenessDisplayProgress / 100;
        // Lightweight outer glow stroke (avoids expensive Canvas2D shadowBlur on iOS Safari CPU)
        ctx.save();
        ctx.strokeStyle = `rgba(16, 185, 129, ${(0.18 + pct * 0.25).toFixed(2)})`;
        ctx.lineWidth   = 6 + pct * 3;
        ctx.beginPath();
        ctx.ellipse(100, 100, 56, 76, 0, 0, 2 * Math.PI);
        ctx.stroke();

        ctx.strokeStyle = `rgba(16, 185, 129, ${(0.45 + pct * 0.55).toFixed(2)})`;
        ctx.lineWidth   = 2.5 + pct * 1.2;
        ctx.beginPath();
        ctx.ellipse(100, 100, 56, 76, 0, 0, 2 * Math.PI);
        ctx.stroke();
        ctx.restore();
    }

    // Throttle DOM writes to when integer % changes to prevent 120Hz layout/paint thrashing on mobile
    const displayPercent = Math.floor(faceScanLivenessDisplayProgress);
    if (displayPercent !== _lastOverlayPct) {
        _lastOverlayPct = displayPercent;
        const progressBar = document.getElementById(faceScanIsSettings ? 'settings-scan-progress-bar' : 'scan-progress-bar');
        if (progressBar) {
            progressBar.style.width = displayPercent + '%';
        }
        if (faceScanStatusEl && faceScanActive && !faceScanLivenessVerified) {
            faceScanStatusEl.className = 'face-status';
            let textSpan = faceScanStatusEl.querySelector('.scan-status-text');
            const statusText = (displayPercent >= 100) ? 'Authenticating...' : `Scanning (${displayPercent}%)`;
            if (!textSpan || !faceScanStatusEl.querySelector('.fa-circle-notch')) {
                faceScanStatusEl.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> <span class="scan-status-text">${statusText}</span>`;
            } else {
                textSpan.textContent = statusText;
            }
        }
    }

    // Check completion: only trigger once bar reaches 100% AND descriptor is captured
    if (faceScanLivenessDisplayProgress >= 100 && !faceScanLivenessVerified && faceCapturedDescriptor) {
        faceScanLivenessVerified = true;
        _onFaceScanComplete();
        return;
    }

    faceScanAnimationId = requestAnimationFrame(runFaceScanOverlay);
}

let _faceScanGen = 0;
let _scanVideoWaitStart = 0;
let _scanModelWaitStart = 0;

// ── Sequential detection & extraction loop (prevents mobile WebGL GPU thread contention) ──
async function runFaceScanLoop(gen) {
    const activeGen = (gen !== undefined) ? gen : _faceScanGen;
    if (!faceScanActive || faceScanLivenessVerified || activeGen !== _faceScanGen) return;
    // Guard: stop if profile setup is visible (login scan only)
    if (!faceScanIsSettings && profileSetupSection && !profileSetupSection.classList.contains('hidden')) {
        stopFaceScanFlow();
        return;
    }

    const isMobileDevice = _isMobileUA() || window.innerWidth <= 768;
    const loopDelay = faceScanFaceInFrame ? (isMobileDevice ? 80 : 50) : 130;
    const video = faceScanVideoEl;

    // Wait for video stream frames (with iOS play-nudge + 6s watchdog so it never spins forever)
    if (!video || video.readyState < 2 || !(video.videoWidth > 0)) {
        if (!_scanVideoWaitStart) _scanVideoWaitStart = Date.now();
        if (video && video.srcObject && video.paused) {
            try { video.play().catch(() => {}); } catch(e) {}
        }
        if (Date.now() - _scanVideoWaitStart > 6000) {
            _scanVideoWaitStart = 0;
            const faceNotFoundEl = document.getElementById(faceScanIsSettings ? 'settings-face-not-found' : 'face-not-found');
            stopFaceScanFlow();
            if (faceScanStatusEl) {
                faceScanStatusEl.className = 'face-status error';
                faceScanStatusEl.innerHTML = '<i class="fas fa-circle-xmark"></i> Camera Slow to Respond';
            }
            if (faceScanDetailEl) faceScanDetailEl.textContent = 'Please tap Try Again.';
            if (faceNotFoundEl) {
                const msgEl = faceNotFoundEl.querySelector('.face-not-found-msg');
                if (msgEl) msgEl.innerHTML = 'Camera took too long.<br>Please tap Try Again.';
                faceNotFoundEl.classList.remove('hidden');
            }
            return;
        }
        if (faceScanActive && activeGen === _faceScanGen) {
            faceScanTimerId = setTimeout(() => runFaceScanLoop(activeGen), isMobileDevice ? 110 : 70);
        }
        return;
    }
    _scanVideoWaitStart = 0;

    // Show models-loading state if models are still initializing (with fallback trigger)
    if (!faceModelsLoaded) {
        if (!_scanModelWaitStart) _scanModelWaitStart = Date.now();
        faceNoFaceCount = 0;
        loadFaceModels();
        if (faceScanStatusEl) {
            let textSpan = faceScanStatusEl.querySelector('.scan-status-text');
            if (textSpan && faceScanStatusEl.querySelector('.fa-circle-notch')) {
                textSpan.textContent = 'Loading AI Models...';
            } else {
                faceScanStatusEl.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> <span class="scan-status-text">Loading AI Models...</span>';
            }
        }
        if (faceScanDetailEl) {
            faceScanDetailEl.textContent = (Date.now() - _scanModelWaitStart > 6000)
                ? 'Still downloading AI models on mobile network...'
                : 'Preparing face recognition...';
        }
        if (faceScanActive && activeGen === _faceScanGen) {
            faceScanTimerId = setTimeout(() => runFaceScanLoop(activeGen), isMobileDevice ? 150 : 90);
        }
        return;
    }
    _scanModelWaitStart = 0;

    // Wait cleanly for any one-time shader warmup to finish before running inference
    if (_modelsWarmupPromise) {
        try { await _modelsWarmupPromise; } catch(e) {}
    }
    if (!faceScanActive || faceScanLivenessVerified || activeGen !== _faceScanGen) return;

    // Prevent overlapping async frames
    if (faceScanIsProcessing) {
        if (faceScanActive && activeGen === _faceScanGen) {
            faceScanTimerId = setTimeout(() => runFaceScanLoop(activeGen), 40);
        }
        return;
    }

    faceScanIsProcessing = true;
    const faceNotFoundEl = document.getElementById(faceScanIsSettings ? 'settings-face-not-found' : 'face-not-found');
    const neededSamples = isMobileDevice ? 2 : 3;

    try {
        let hasFace = false;
        let guidanceText = 'Hold steady...';

        if (_descriptorSamples.length < neededSamples) {
            _descriptorExtracting = true;
            // Sample #1 on mobile skips flip-TTA for instant unlock (~90ms); follow-up samples enable flip-TTA for peak angle accuracy
            const useTtaNow = !isMobileDevice || _descriptorSamples.length >= 1;
            const fullDet = await extractFaceDescriptor(video, { withTta: useTtaNow });
            _descriptorExtracting = false;
            if (!faceScanActive || faceScanLivenessVerified || activeGen !== _faceScanGen) return;

            if (fullDet && fullDet.descriptor) {
                hasFace = true;
                _descriptorSamples.push(fullDet.descriptor);
                _descriptorSampleWeights.push(fullDet.quality || 0.8);
                faceCapturedDescriptor = computeCentroidDescriptor(_descriptorSamples, _descriptorSampleWeights);
            } else if (fullDet) {
                hasFace = true;
                if (fullDet.reason === 'too_far') guidanceText = 'Move slightly closer...';
                else if (fullDet.reason === 'bad_landmarks') guidanceText = 'Keep face well lit & clear...';
            }
        } else {
            const detection = await detectFaceFast(video);
            if (!faceScanActive || faceScanLivenessVerified || activeGen !== _faceScanGen) return;
            hasFace = !!detection;
        }

        if (!hasFace) {
            faceNoFaceCount++;
            faceScanFaceInFrame = false;
            if (faceNoFaceCount >= FACE_NO_FACE_MAX) {
                stopFaceScanFlow();
                if (faceScanStatusEl) {
                    faceScanStatusEl.className = 'face-status error';
                    faceScanStatusEl.innerHTML = '<i class="fas fa-circle-xmark"></i> Face Not Detected';
                }
                if (faceScanDetailEl) faceScanDetailEl.textContent = '';
                if (faceNotFoundEl)   faceNotFoundEl.classList.remove('hidden');
                return;
            }
            if (faceScanDetailEl) faceScanDetailEl.textContent = 'Center face inside the green guide';
            return;
        }

        // Face detected in frame
        faceScanFaceInFrame = true;
        faceNoFaceCount = 0;
        if (faceNotFoundEl) faceNotFoundEl.classList.add('hidden');
        if (faceScanDetailEl) faceScanDetailEl.textContent = guidanceText;

        // If progress reached 100% right as descriptor completed, trigger completion cleanly
        if (faceScanLivenessDisplayProgress >= 100 && !faceScanLivenessVerified && faceCapturedDescriptor) {
            faceScanLivenessVerified = true;
            _onFaceScanComplete();
        }
    } catch(err) {
        _descriptorExtracting = false;
        console.warn('[FaceID] Scan loop error:', err);
    } finally {
        _descriptorExtracting = false;
        faceScanIsProcessing = false;
        if (faceScanActive && !faceScanLivenessVerified && activeGen === _faceScanGen) {
            faceScanTimerId = setTimeout(() => runFaceScanLoop(activeGen), loopDelay);
        }
    }
}

// Helper: persist multi-pose scan results into local DB and return user's synced gallery + centroid
function _saveAndCollectGallery(faceUserId, descriptorsToAdd, nickname, profilePic) {
    saveUserInDatabase(faceUserId, descriptorsToAdd, nickname, profilePic);
    const updatedUser = getRegisteredUsers().find(u => u.faceUserId === faceUserId);
    const centroid = (updatedUser && updatedUser.descriptor) ? new Float32Array(updatedUser.descriptor) : null;
    const gallery = (updatedUser && Array.isArray(updatedUser.descriptors)) ? updatedUser.descriptors : null;
    return { centroid, gallery };
}

// Called when liveness + face verification is complete (bulletproof against localStorage/network errors)
async function _onFaceScanComplete() {
    const descriptor = faceCapturedDescriptor;
    const scanQueries = [];
    if (descriptor) scanQueries.push(descriptor);
    for (const s of _descriptorSamples) {
        const n = normalizeDescriptor(s);
        if (n) scanQueries.push(n);
    }
    const scanArrays = scanQueries.map(v => Array.from(v));

    try {
        if (faceScanIsSettings) {
            saveBiometrics(null, faceScanVideoEl);
            const faceId = localStorage.getItem('piktalk_face_userid');
            if (descriptor) _safeLocalSet('piktalk_face_descriptor', JSON.stringify(Array.from(descriptor)));
            if (faceId && scanArrays.length > 0) {
                const nickname = localStorage.getItem('piktalk_face_nickname') || '';
                const { centroid, gallery } = _saveAndCollectGallery(faceId, scanArrays, nickname, myProfilePic || null);
                _syncFaceToServer(faceId, centroid || descriptor, nickname, myProfilePic || null, gallery);
            } else if (descriptor) {
                saveFaceDescriptor(descriptor);
            }
            handleScanSuccess('Face ID registered successfully!');
            _reScanOriginUserId = null;
            return;
        }

        // ── Step 1: Check local device multi-pose database first (fast) ──
        const localMatchRes = findMatchingUserDetailed(descriptor, {
            isReScan: faceScanIsReScan,
            originUserId: _reScanOriginUserId,
            queries: _descriptorSamples
        });
        const localMatch = localMatchRes ? localMatchRes.user : null;

        if (localMatch) {
            console.log(`[FaceID] Local match found: "${localMatch.nickname}" (ID: ${localMatch.faceUserId}, score: ${localMatchRes.distance.toFixed(4)})`);
            _safeLocalSet('piktalk_face_userid', localMatch.faceUserId);
            myUserId = localMatch.faceUserId;
            try { sessionStorage.setItem('piktalk_userId', localMatch.faceUserId); } catch(e) {}

            saveBiometrics(null, faceScanVideoEl);

            if (localMatch.nickname) {
                _safeLocalSet('piktalk_face_nickname', localMatch.nickname);
                const profKey = `piktalk_profile_${localMatch.faceUserId}`;
                let prof = {};
                try { prof = JSON.parse(localStorage.getItem(profKey) || '{}'); } catch(e) {}
                prof.nickname = localMatch.nickname;
                prof.profilePic = myProfilePic || localMatch.profilePic || null;
                _safeLocalSet(profKey, JSON.stringify(prof));
            } else {
                localStorage.removeItem('piktalk_face_nickname');
            }

            if (descriptor) {
                try {
                    const toLearn = localMatchRes.confidentForLearning ? scanArrays : null;
                    const { centroid, gallery } = _saveAndCollectGallery(
                        localMatch.faceUserId,
                        toLearn,
                        localMatch.nickname,
                        myProfilePic || localMatch.profilePic || null
                    );
                    const activeDesc = centroid || descriptor;
                    _safeLocalSet('piktalk_face_descriptor', JSON.stringify(Array.from(activeDesc)));
                    _syncFaceToServer(
                        localMatch.faceUserId,
                        activeDesc,
                        localMatch.nickname || '',
                        myProfilePic || localMatch.profilePic || null,
                        gallery
                    );
                } catch(e) {
                    saveUserInDatabase(localMatch.faceUserId, null, localMatch.nickname, myProfilePic || localMatch.profilePic || null);
                }
            }

            handleScanSuccess('Access Granted!');
            _reScanOriginUserId = null;
            return;
        }

        // ── Step 2: No local match → query server multi-pose registry for cross-device match (bounded 3.5s timeout) ──
        if (descriptor && navigator.onLine !== false) {
            if (faceScanStatusEl) {
                faceScanStatusEl.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Checking identity...';
            }

            try {
                const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
                const abortTimer = ctrl ? setTimeout(() => ctrl.abort(), 3500) : null;
                const resp = await fetch('/api/face/match', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: ctrl ? ctrl.signal : undefined,
                    body: JSON.stringify({
                        descriptor: Array.from(descriptor),
                        descriptors: _descriptorSamples.slice(0, 4).map(d => Array.from(d)),
                        isReScan: faceScanIsReScan,
                        originUserId: _reScanOriginUserId
                    })
                });
                if (abortTimer) clearTimeout(abortTimer);
                if (resp.ok) {
                    const data = await resp.json();
                    if (data.matched && data.nickname && data.nickname.trim()) {
                        console.log('[FaceID] Cross-device match found! User:', data.faceUserId, 'score:', data.distance);
                        _safeLocalSet('piktalk_face_userid', data.faceUserId);
                        myUserId = data.faceUserId;
                        try { sessionStorage.setItem('piktalk_userId', data.faceUserId); } catch(e) {}

                        saveBiometrics(null, faceScanVideoEl);

                        if (data.nickname) {
                            _safeLocalSet('piktalk_face_nickname', data.nickname);
                        } else {
                            localStorage.removeItem('piktalk_face_nickname');
                        }

                        const profKey = `piktalk_profile_${data.faceUserId}`;
                        _safeLocalSet(profKey, JSON.stringify({ nickname: data.nickname || '', profilePic: myProfilePic || data.profilePic || null }));

                        const combinedIncoming = [];
                        if (Array.isArray(data.descriptors)) {
                            data.descriptors.forEach(d => { if (Array.isArray(d)) combinedIncoming.push(d); });
                        } else if (Array.isArray(data.descriptor)) {
                            combinedIncoming.push(data.descriptor);
                        }
                        if (typeof data.distance !== 'number' || data.distance < 0.44) {
                            scanArrays.forEach(a => combinedIncoming.push(a));
                        }

                        const { centroid, gallery } = _saveAndCollectGallery(
                            data.faceUserId,
                            combinedIncoming,
                            data.nickname || '',
                            myProfilePic || data.profilePic || null
                        );
                        const activeDesc = centroid || descriptor;
                        _safeLocalSet('piktalk_face_descriptor', JSON.stringify(Array.from(activeDesc)));
                        _syncFaceToServer(data.faceUserId, activeDesc, data.nickname || '', myProfilePic || data.profilePic || null, gallery);

                        handleScanSuccess('Welcome back!');
                        _reScanOriginUserId = null;
                        return;
                    }
                }
            } catch(e) {
                console.warn('[FaceID] Server match skipped/timed out, continuing as new user:', e);
            }
        }

        // ── Step 3: Truly new user — create profile with initial multi-frame pose exemplars ──
        console.log('[FaceID] No match found. Registering as new person.');
        const newFaceUserId = 'u-face-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        _safeLocalSet('piktalk_face_userid', newFaceUserId);
        myUserId = newFaceUserId;
        try { sessionStorage.setItem('piktalk_userId', newFaceUserId); } catch(e) {}
        localStorage.removeItem('piktalk_face_nickname');

        const newProfKey = `piktalk_profile_${newFaceUserId}`;
        _safeLocalSet(newProfKey, JSON.stringify({ nickname: '', profilePic: null }));

        saveBiometrics(null, faceScanVideoEl);

        if (descriptor) {
            const { centroid, gallery } = _saveAndCollectGallery(newFaceUserId, scanArrays, '', myProfilePic || null);
            const activeDesc = centroid || descriptor;
            _safeLocalSet('piktalk_face_descriptor', JSON.stringify(Array.from(activeDesc)));
            _syncFaceToServer(newFaceUserId, activeDesc, '', myProfilePic || null, gallery);
        }
        handleScanSuccess('Biometrics Registered!');
        _reScanOriginUserId = null;
    } catch (fatalErr) {
        console.error('[FaceID] Scan completion recovery:', fatalErr);
        _reScanOriginUserId = null;
        handleScanSuccess('Biometrics Registered!');
    }
}

// Push a face centroid + multi-pose exemplar gallery to the server face registry
async function _syncFaceToServer(faceUserId, descriptor, nickname, profilePic, descriptors = null) {
    try {
        await fetch('/api/face/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                faceUserId,
                descriptor: Array.from(descriptor),
                descriptors: Array.isArray(descriptors) ? descriptors.slice(0, FACE_MAX_EXEMPLARS) : undefined,
                nickname: nickname || '',
                profilePic: profilePic || null
            })
        });
        console.log('[FaceID] Synced multi-pose profile to server:', faceUserId);
    } catch(e) {
        console.warn('[FaceID] Server sync failed (offline?):', e);
    }
}

// Save signature and snapshot avatar thumbnail from live camera
function saveBiometrics(signature, video) {
    try {
        if (signature) {
            localStorage.setItem('piktalk_face_signature', JSON.stringify(Array.from(signature)));
        }
        
        if (!video) return;
        const thumbSize = 240;
        const thumbCanvas = document.createElement('canvas');
        thumbCanvas.width = thumbSize;
        thumbCanvas.height = thumbSize;
        const thumbCtx = thumbCanvas.getContext('2d');
        
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        const size = Math.min(vw || 300, vh || 300) || 300;
        const sx = ((vw || 300) - size) / 2;
        const sy = ((vh || 300) - size) / 2;
        
        let capturedOk = false;
        try {
            if (vw > 0 && vh > 0) {
                // Mirror horizontally to match front selfie camera preview
                thumbCtx.translate(thumbSize, 0);
                thumbCtx.scale(-1, 1);
                thumbCtx.drawImage(video, sx, sy, size, size, 0, 0, thumbSize, thumbSize);
                thumbCtx.setTransform(1, 0, 0, 1, 0, 0);
                capturedOk = true;
            }
        } catch(e) {
            console.warn('[FaceID] Direct video snapshot draw failed:', e);
        }
        
        if (!capturedOk && _downscaleCanvas) {
            try {
                thumbCtx.translate(thumbSize, 0);
                thumbCtx.scale(-1, 1);
                thumbCtx.drawImage(_downscaleCanvas, 0, 0, _downscaleCanvas.width, _downscaleCanvas.height, 0, 0, thumbSize, thumbSize);
                thumbCtx.setTransform(1, 0, 0, 1, 0, 0);
                capturedOk = true;
            } catch(e) {}
        }
        
        if (capturedOk) {
            const avatarDataURL = thumbCanvas.toDataURL('image/jpeg', 0.84);
            myProfilePic = avatarDataURL;
            
            // Update nickname modal avatar preview immediately
            if (avatarPreviewImg) {
                avatarPreviewImg.src = avatarDataURL;
                avatarPreviewImg.classList.remove('hidden');
                avatarPreviewImg.style.objectFit = 'cover';
            }
            if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
            
            // Update local profile storage
            let currentProfile = {};
            try { currentProfile = JSON.parse(localStorage.getItem(_profileKey()) || '{}'); } catch(e) {}
            currentProfile.profilePic = avatarDataURL;
            _safeLocalSet(_profileKey(), JSON.stringify(currentProfile));

            // Also update in registered users database (ONLY update profilePic, NEVER contaminate descriptor!)
            const faceUserId = localStorage.getItem('piktalk_face_userid');
            if (faceUserId) {
                const nick = currentProfile.nickname || '';
                saveUserInDatabase(faceUserId, null, nick, avatarDataURL);
            }
        }
    } catch(e) {
        console.error("Error saving biometrics:", e);
    }
}

let _zoomLockInterval = null;

function enforceCameraZoom(stream) {
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;

    const applyZoomConstraint = () => {
        try {
            if (track && track.readyState === 'live' && track.getCapabilities && track.applyConstraints) {
                const caps = track.getCapabilities();
                if (caps && caps.zoom) {
                    const minZoom = (typeof caps.zoom.min === 'number') ? caps.zoom.min : 1;
                    track.applyConstraints({ advanced: [{ zoom: minZoom }] }).catch(() => {});
                }
            }
        } catch(e) {}
    };

    applyZoomConstraint();
    setTimeout(applyZoomConstraint, 150);

    try {
        track.onunmute = () => applyZoomConstraint();
    } catch(e) {}
}

// Open camera stream and kick off scan loops
function startFaceScanFlow(isSettings = false, isReScan = false) {
    const hadActiveStream = !!faceScanStream;
    stopFaceScanFlow();
    const myGen = ++_faceScanGen;
    loadFaceModels();

    faceScanIsSettings = isSettings;
    faceScanIsReScan   = isReScan;
    faceScanActive     = true;
    faceScanLivenessProgress = 0;
    faceScanLivenessDisplayProgress = 0;
    faceScanLivenessVerified = false;
    faceScanFaceInFrame  = false;
    faceScanDemoRunning = false;
    faceScanIsProcessing = false;
    faceNoFaceCount     = 0;
    facePrevLandmarks   = null;
    faceMotionSum       = 0;
    faceCapturedDescriptor = null;
    _descriptorSamples     = [];
    _descriptorSampleWeights = [];
    _descriptorExtracting  = false;
    _lastOverlayTick       = 0;
    _lastOverlayPct        = -1;
    _scanVideoWaitStart    = 0;
    _scanModelWaitStart    = 0;

    if (isSettings) {
        faceScanVideoEl  = settingsVideo;
        faceScanCanvasEl = settingsCanvas;
        faceScanStatusEl = settingsScanStatus;
        faceScanDetailEl = null;
    } else {
        faceScanVideoEl  = faceVideo;
        faceScanCanvasEl = faceCanvas;
        faceScanStatusEl = faceStatus;
        faceScanDetailEl = faceDetail;
        if (!isReScan) {
            _reScanOriginUserId = null;
        }
        // Clear any stale identity from a previous session so it cannot bleed
        // into the new scan and show the wrong person's nickname.
        localStorage.removeItem('piktalk_face_userid');
        localStorage.removeItem('piktalk_face_nickname');
        try { sessionStorage.removeItem('piktalk_userId'); } catch(e) {}
        myUserId = '';
        myNickname = '';
        myProfilePic = null;
        if (nicknameInput) {
            nicknameInput.value = '';
            nicknameInput.placeholder = 'Enter Nickname...';
        }
    }

    if (!faceScanVideoEl) return;

    const scanner = faceScanVideoEl.closest('.circular-scanner');
    if (scanner) { scanner.className = 'circular-scanner scanning'; scanner.style.borderColor = ''; }

    if (faceScanStatusEl) {
        faceScanStatusEl.className = 'face-status';
        faceScanStatusEl.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> <span class="scan-status-text">Starting Camera...</span>';
    }
    const initialBar = document.getElementById(isSettings ? 'settings-scan-progress-bar' : 'scan-progress-bar');
    if (initialBar) initialBar.style.width = '0%';

    // Hide face-not-found overlay
    const faceNotFoundEl = document.getElementById(faceScanIsSettings ? 'settings-face-not-found' : 'face-not-found');
    if (faceNotFoundEl) faceNotFoundEl.classList.add('hidden');

    if (faceScanVideoEl) {
        faceScanVideoEl.style.display = 'block';
        faceScanVideoEl.style.visibility = 'visible';
        faceScanVideoEl.style.opacity = '1';
        faceScanVideoEl.classList.remove('ready');
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (faceScanStatusEl) {
            faceScanStatusEl.className = 'face-status error';
            faceScanStatusEl.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Camera Unavailable';
        }
        return;
    }

    const isMob = _isMobileUA();
    const videoConstraints = isMob
        ? { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 480 } }
        : { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } };

    const acquireStream = async () => {
        // If we just stopped a live stream in the same tick, give mobile camera hardware 70ms to release
        if (hadActiveStream) await new Promise(res => setTimeout(res, 70));
        if (!faceScanActive || myGen !== _faceScanGen) return null;

        const withTimeout = (promise, ms) => Promise.race([
            promise,
            new Promise((_, rej) => setTimeout(() => rej(new Error('Camera timeout')), ms))
        ]);

        try {
            return await withTimeout(navigator.mediaDevices.getUserMedia({ video: videoConstraints }), 4500);
        } catch (e1) {
            if (!faceScanActive || myGen !== _faceScanGen) return null;
            try {
                return await withTimeout(navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } }), 3500);
            } catch (e2) {
                if (!faceScanActive || myGen !== _faceScanGen) return null;
                return await withTimeout(navigator.mediaDevices.getUserMedia({ video: true }), 3500);
            }
        }
    };

    acquireStream()
        .then(stream => {
            if (!stream || !faceScanActive || myGen !== _faceScanGen) {
                if (stream) {
                    try { stream.getTracks().forEach(t => { try { t.stop(); } catch(e) {} }); } catch(e) {}
                }
                return;
            }
            faceScanStream = stream;
            enforceCameraZoom(stream);

            if (faceScanVideoEl) {
                faceScanVideoEl.muted = true;
                faceScanVideoEl.defaultMuted = true;
                faceScanVideoEl.playsInline = true;
                faceScanVideoEl.setAttribute('muted', '');
                faceScanVideoEl.setAttribute('playsinline', 'true');
                faceScanVideoEl.setAttribute('webkit-playsinline', 'true');
                faceScanVideoEl.setAttribute('autoplay', '');
                faceScanVideoEl.srcObject = stream;
                faceScanVideoEl.style.display = 'block';
                faceScanVideoEl.style.visibility = 'visible';
                faceScanVideoEl.style.opacity = '1';
                faceScanVideoEl.classList.add('ready');

                faceScanVideoEl.onloadedmetadata = () => {
                    if (myGen !== _faceScanGen) return;
                    enforceCameraZoom(stream);
                    if (faceScanVideoEl) {
                        faceScanVideoEl.style.transform = 'scaleX(-1)';
                        faceScanVideoEl.style.webkitTransform = 'scaleX(-1)';
                    }
                    if (faceScanVideoEl && faceScanVideoEl.paused) {
                        try { faceScanVideoEl.play().catch(() => {}); } catch(e) {}
                    }
                };

                const scanner = faceScanVideoEl.closest('.circular-scanner');
                if (scanner) {
                    scanner.classList.add('scanning', 'has-video');
                }

                let loopsStarted = false;
                const startLoops = () => {
                    if (loopsStarted || !faceScanActive || myGen !== _faceScanGen) return;
                    loopsStarted = true;
                    if (faceScanVideoEl) {
                        faceScanVideoEl.style.opacity = '1';
                        faceScanVideoEl.classList.add('ready');
                    }

                    const WARMUP_MS = (faceScanIsReScan || faceScanIsSettings) ? 60 : 40;
                    if (faceScanTimerId) clearTimeout(faceScanTimerId);
                    faceScanTimerId = setTimeout(() => {
                        if (!faceScanActive || myGen !== _faceScanGen) return;
                        if (faceScanStatusEl) {
                            faceScanStatusEl.className = 'face-status';
                            let textSpan = faceScanStatusEl.querySelector('.scan-status-text');
                            if (textSpan && faceScanStatusEl.querySelector('.fa-circle-notch')) {
                                textSpan.textContent = 'Scanning (0%)';
                            } else {
                                faceScanStatusEl.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> <span class="scan-status-text">Scanning (0%)</span>';
                            }
                        }
                        if (faceScanDetailEl && !faceScanIsSettings) faceScanDetailEl.textContent = 'Hold steady...';
                        if (faceScanTimerId) clearTimeout(faceScanTimerId);
                        faceScanTimerId = setTimeout(() => runFaceScanLoop(myGen), 15);
                    }, WARMUP_MS);

                    if (faceScanAnimationId) cancelAnimationFrame(faceScanAnimationId);
                    _lastOverlayTick = performance.now();
                    faceScanAnimationId = requestAnimationFrame(runFaceScanOverlay);
                };

                if (faceScanVideoEl.readyState >= 2) {
                    startLoops();
                } else {
                    faceScanVideoEl.addEventListener('playing', startLoops, { once: true });
                    faceScanVideoEl.addEventListener('loadeddata', startLoops, { once: true });
                    faceScanVideoEl.addEventListener('canplay', startLoops, { once: true });
                }

                const playPromise = faceScanVideoEl.play();
                if (playPromise !== undefined) {
                    playPromise.then(startLoops).catch(err => {
                        console.warn('Video play warning:', err);
                        startLoops();
                    });
                } else {
                    startLoops();
                }
                // Guaranteed safety kickstart if browser omits media event after srcObject swap
                setTimeout(startLoops, 400);
            }
        })
        .catch(err => {
            if (!faceScanActive || myGen !== _faceScanGen) return;
            console.error('Webcam blocked/timed out:', err);
            stopFaceScanFlow();
            if (faceScanStatusEl) {
                faceScanStatusEl.className = 'face-status error';
                faceScanStatusEl.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Camera Busy or Blocked';
            }
            if (faceScanDetailEl) {
                faceScanDetailEl.textContent = 'Please allow camera access and tap Try Again.';
            }
            const errOverlay = document.getElementById(faceScanIsSettings ? 'settings-face-not-found' : 'face-not-found');
            if (errOverlay) {
                const msgEl = errOverlay.querySelector('.face-not-found-msg');
                if (msgEl) msgEl.innerHTML = 'Camera could not start.<br>Please allow camera access and try again.';
                errOverlay.classList.remove('hidden');
            }
        });
}

function stopFaceScanFlow() {
    _faceScanGen++;
    faceScanActive = false;
    _descriptorExtracting = false;
    faceScanIsProcessing = false;
    _lastOverlayTick = 0;
    _lastOverlayPct = -1;
    _scanVideoWaitStart = 0;
    _scanModelWaitStart = 0;
    if (_zoomLockInterval) { clearInterval(_zoomLockInterval); _zoomLockInterval = null; }
    if (faceScanTimerId) { clearTimeout(faceScanTimerId); faceScanTimerId = null; }
    if (faceScanAnimationId) { cancelAnimationFrame(faceScanAnimationId); faceScanAnimationId = null; }
    if (faceScanStream) {
        try {
            faceScanStream.getTracks().forEach(t => { try { t.stop(); } catch(e) {} });
        } catch(e) {}
        faceScanStream = null;
    }
    if (faceScanVideoEl) {
        faceScanVideoEl.onloadedmetadata = null;
        // NOTE: Do NOT call .pause() on iOS Safari — keep element autoplay-eligible for seamless re-scan!
        faceScanVideoEl.classList.remove('ready');
        try { faceScanVideoEl.srcObject = null; } catch(e) {}
    }
    const scanner = faceScanVideoEl ? faceScanVideoEl.closest('.circular-scanner') : null;
    if (scanner) scanner.classList.remove('has-video');
}

// Success feedback state transition
function handleScanSuccess(statusText) {
    stopFaceScanFlow();
    
    if (faceScanStatusEl) {
        faceScanStatusEl.className = 'face-status success';
        faceScanStatusEl.innerHTML = `<i class="fas fa-circle-check"></i> ${statusText}`;
    }
    if (faceScanDetailEl) {
        faceScanDetailEl.textContent = 'Biometric signature matched.';
    }
    
    if (faceScanVideoEl) {
        const scanner = faceScanVideoEl.closest('.circular-scanner');
        if (scanner) {
            scanner.className = 'circular-scanner success';
            scanner.style.borderColor = '';
        }
    }
    
    setTimeout(() => {
        if (faceScanIsSettings) {
            if (settingsScanStatus) {
                settingsScanStatus.className = 'settings-scan-status';
                settingsScanStatus.style.color = '#10b981';
                settingsScanStatus.innerHTML = '<i class="fas fa-circle-check"></i> Face Registered!';
            }
            // Show nickname input form
            if (settingsNicknameForm) {
                const savedProfile = JSON.parse(localStorage.getItem(_profileKey()) || '{}');
                if (settingsNicknameInput) settingsNicknameInput.value = savedProfile.nickname || '';
                settingsNicknameForm.classList.remove('hidden');
                setTimeout(() => { if (settingsNicknameInput) settingsNicknameInput.focus(); }, 100);
            }
            return;
        }
        
        // Load this face's profile (name is isolated per face ID)
        const savedProfile = JSON.parse(localStorage.getItem(_profileKey()) || '{}');
        
        if (statusText === "Access Granted!" || statusText.indexOf("Welcome back") !== -1) {
            // Autofill nickname ONLY from this recognized person's own saved profile
            const recognizedName = savedProfile.nickname || localStorage.getItem('piktalk_face_nickname') || '';
            if (nicknameInput) nicknameInput.value = recognizedName;
            myNickname = recognizedName;
            
            // Display latest captured face photo in avatar preview
            const activePic = myProfilePic || savedProfile.profilePic || null;
            myProfilePic = activePic;
            if (activePic) {
                if (avatarPreviewImg) {
                    avatarPreviewImg.src = activePic;
                    avatarPreviewImg.classList.remove('hidden');
                    avatarPreviewImg.style.objectFit = 'cover';
                }
                if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
            } else {
                if (avatarPreviewImg) {
                    avatarPreviewImg.src = '';
                    avatarPreviewImg.classList.add('hidden');
                }
                if (avatarPreviewIcon) avatarPreviewIcon.classList.remove('hidden');
            }
            
            // Transition view
            if (faceScanSection) faceScanSection.classList.add('hidden');
            if (profileSetupSection) profileSetupSection.classList.remove('hidden');
            updateInputsState();
        } else {
            // First time login or new user on re-scan - clear nickname field and prompt new person to type their name
            myNickname = '';
            if (nicknameInput) {
                nicknameInput.value = '';
                nicknameInput.placeholder = 'Enter Nickname...';
                if (!_isMobileUA()) {
                    setTimeout(() => { try { nicknameInput.focus(); } catch(e) {} }, 100);
                }
            }
            
            // Ensure the freshly captured face is shown in the preview
            if (myProfilePic) {
                if (avatarPreviewImg) {
                    avatarPreviewImg.src = myProfilePic;
                    avatarPreviewImg.classList.remove('hidden');
                    avatarPreviewImg.style.objectFit = 'cover';
                }
                if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
            } else {
                if (avatarPreviewImg) {
                    avatarPreviewImg.src = '';
                    avatarPreviewImg.classList.add('hidden');
                }
                if (avatarPreviewIcon) avatarPreviewIcon.classList.remove('hidden');
            }

            if (faceScanSection) faceScanSection.classList.add('hidden');
            if (profileSetupSection) profileSetupSection.classList.remove('hidden');
            updateInputsState();
        }
    }, faceScanIsReScan ? 120 : 60);
}

// Failure feedback flow
function handleScanFailure(statusText) {
    stopFaceScanFlow();
    
    if (faceScanStatusEl) {
        faceScanStatusEl.className = 'face-status error';
        faceScanStatusEl.innerHTML = `<i class="fas fa-circle-xmark"></i> ${statusText}`;
    }
    if (faceScanDetailEl) {
        faceScanDetailEl.textContent = 'Face verification failed.';
    }
    
    if (faceScanVideoEl) {
        const scanner = faceScanVideoEl.closest('.circular-scanner');
        if (scanner) {
            scanner.className = 'circular-scanner error';
            scanner.style.borderColor = '';
        }
    }
    
    // Show face-not-found overlay with mismatch message (without deleting stored credentials)
    const overlayId = faceScanIsSettings ? 'settings-face-not-found' : 'face-not-found';
    const faceNotFoundEl = document.getElementById(overlayId);
    if (faceNotFoundEl) {
        const msgEl = faceNotFoundEl.querySelector('.face-not-found-msg');
        if (msgEl) {
            msgEl.innerHTML = 'Biometric mismatch.<br>Face did not match stored credentials.';
        }
        faceNotFoundEl.classList.remove('hidden');
    }
}

// Simulates Face scan for modal step
function simulateFaceScan() {
    if (faceScanDemoRunning) return;
    faceScanDemoRunning = true;
    stopFaceScanFlow();
    
    faceScanLivenessProgress = 0;
    
    const scanner = faceVideo ? faceVideo.closest('.circular-scanner') : null;
    if (scanner) {
        scanner.className = 'circular-scanner scanning';
        scanner.style.borderColor = '';
    }
    
    let interval = setInterval(() => {
        faceScanLivenessProgress += 10;
        if (faceStatus) {
            faceStatus.className = 'face-status';
            faceStatus.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Simulating Biometrics (${faceScanLivenessProgress}%)`;
        }
        if (faceDetail) {
            faceDetail.textContent = 'Demo Mode: Simulating eye blink & head orientation check...';
        }
        
        if (faceScanLivenessProgress >= 100) {
            clearInterval(interval);
            
            const users = getRegisteredUsers();
            if (users.length > 0) {
                // Prompt user to select profile simulation mode (match vs new user)
                const userListText = users.map((u, i) => `${i + 1}. ${u.nickname || 'Unnamed User'}`).join('\n');
                const simulateMatch = confirm(`Simulate matching an existing profile?\n\nRegistered profiles:\n${userListText}\n\nClick "OK" to simulate matching existing, or "Cancel" to simulate a new user (brother).`);
                
                if (simulateMatch) {
                    const u = users[0];
                    localStorage.setItem('piktalk_face_userid', u.faceUserId);
                    myUserId = u.faceUserId;
                    sessionStorage.setItem('piktalk_userId', u.faceUserId);
                    handleScanSuccess("Access Granted!");
                } else {
                    // Simulate new user (brother)
                    const newFaceUserId = 'u-face-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
                    localStorage.setItem('piktalk_face_userid', newFaceUserId);
                    myUserId = newFaceUserId;
                    sessionStorage.setItem('piktalk_userId', newFaceUserId);

                    // Register mock signature
                    const mockSignature = Array(128).fill(0).map(() => Math.random());
                    saveUserInDatabase(newFaceUserId, mockSignature, '', null);
                    
                    // Create mock colored avatar (different color for new user)
                    const mockCanvas = document.createElement('canvas');
                    mockCanvas.width = 150;
                    mockCanvas.height = 150;
                    const mockCtx = mockCanvas.getContext('2d');
                    const gradient = mockCtx.createLinearGradient(0, 0, 150, 150);
                    gradient.addColorStop(0, '#f59e0b');
                    gradient.addColorStop(1, '#ef4444');
                    mockCtx.fillStyle = gradient;
                    mockCtx.fillRect(0, 0, 150, 150);
                    
                    mockCtx.fillStyle = '#ffffff';
                    mockCtx.beginPath();
                    mockCtx.arc(75, 75, 45, 0, 2*Math.PI);
                    mockCtx.fill();
                    mockCtx.fillStyle = '#f59e0b';
                    mockCtx.beginPath();
                    mockCtx.arc(60, 65, 5, 0, 2*Math.PI);
                    mockCtx.arc(90, 65, 5, 0, 2*Math.PI);
                    mockCtx.fill();
                    mockCtx.strokeStyle = '#f59e0b';
                    mockCtx.lineWidth = 4;
                    mockCtx.beginPath();
                    mockCtx.arc(75, 75, 25, 0.1 * Math.PI, 0.9 * Math.PI);
                    mockCtx.stroke();
                    
                    const mockAvatarDataURL = mockCanvas.toDataURL();
                    myProfilePic = mockAvatarDataURL;
                    
                    if (avatarPreviewImg) {
                        avatarPreviewImg.src = mockAvatarDataURL;
                        avatarPreviewImg.classList.remove('hidden');
                        avatarPreviewImg.style.objectFit = 'cover';
                    }
                    if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
                    
                    const profile = { nickname: '', profilePic: mockAvatarDataURL };
                    localStorage.setItem(_profileKey(), JSON.stringify(profile));
                    
                    handleScanSuccess("Biometrics Registered!");
                }
            } else {
                // Generate new permanent face-based user ID
                const newFaceUserId = 'u-face-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
                localStorage.setItem('piktalk_face_userid', newFaceUserId);
                myUserId = newFaceUserId;
                sessionStorage.setItem('piktalk_userId', newFaceUserId);

                // Register mock signature
                const mockSignature = Array(128).fill(0).map(() => Math.random());
                saveUserInDatabase(newFaceUserId, mockSignature, '', null);
                
                // Create mock colored avatar
                const mockCanvas = document.createElement('canvas');
                mockCanvas.width = 150;
                mockCanvas.height = 150;
                const mockCtx = mockCanvas.getContext('2d');
                const gradient = mockCtx.createLinearGradient(0, 0, 150, 150);
                gradient.addColorStop(0, '#10b981');
                gradient.addColorStop(1, '#3b82f6');
                mockCtx.fillStyle = gradient;
                mockCtx.fillRect(0, 0, 150, 150);
                
                mockCtx.fillStyle = '#ffffff';
                mockCtx.beginPath();
                mockCtx.arc(75, 75, 45, 0, 2*Math.PI);
                mockCtx.fill();
                mockCtx.fillStyle = '#10b981';
                mockCtx.beginPath();
                mockCtx.arc(60, 65, 5, 0, 2*Math.PI);
                mockCtx.arc(90, 65, 5, 0, 2*Math.PI);
                mockCtx.fill();
                mockCtx.strokeStyle = '#10b981';
                mockCtx.lineWidth = 4;
                mockCtx.beginPath();
                mockCtx.arc(75, 75, 25, 0.1 * Math.PI, 0.9 * Math.PI);
                mockCtx.stroke();
                
                const mockAvatarDataURL = mockCanvas.toDataURL();
                myProfilePic = mockAvatarDataURL;
                
                if (avatarPreviewImg) {
                    avatarPreviewImg.src = mockAvatarDataURL;
                    avatarPreviewImg.classList.remove('hidden');
                    avatarPreviewImg.style.objectFit = 'cover';
                }
                if (avatarPreviewIcon) avatarPreviewIcon.classList.add('hidden');
                
                const profile = { nickname: '', profilePic: mockAvatarDataURL };
                localStorage.setItem(_profileKey(), JSON.stringify(profile));
                
                handleScanSuccess("Biometrics Registered!");
            }
        }
    }, 150);
}

// Simulates Face scan for Settings step
function simulateSettingsFaceScan() {
    if (faceScanDemoRunning) return;
    faceScanDemoRunning = true;
    stopFaceScanFlow();
    
    faceScanLivenessProgress = 0;
    
    const scanner = settingsVideo ? settingsVideo.closest('.circular-scanner') : null;
    if (scanner) {
        scanner.className = 'circular-scanner scanning';
        scanner.style.borderColor = '';
    }
    
    let interval = setInterval(() => {
        faceScanLivenessProgress += 10;
        if (settingsScanStatus) {
            settingsScanStatus.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Simulating Biometrics (${faceScanLivenessProgress}%)`;
        }
        
        if (faceScanLivenessProgress >= 100) {
            clearInterval(interval);
            
            const mockSignature = Array(128).fill(0).map(() => Math.random());
            localStorage.setItem('piktalk_face_descriptor', JSON.stringify(mockSignature));
            localStorage.setItem('piktalk_face_signature', JSON.stringify([1]));
            
            const mockCanvas = document.createElement('canvas');
            mockCanvas.width = 150;
            mockCanvas.height = 150;
            const mockCtx = mockCanvas.getContext('2d');
            const gradient = mockCtx.createLinearGradient(0, 0, 150, 150);
            gradient.addColorStop(0, '#10b981');
            gradient.addColorStop(1, '#8b5cf6');
            mockCtx.fillStyle = gradient;
            mockCtx.fillRect(0, 0, 150, 150);
            
            mockCtx.fillStyle = '#ffffff';
            mockCtx.beginPath();
            mockCtx.arc(75, 75, 45, 0, 2*Math.PI);
            mockCtx.fill();
            mockCtx.fillStyle = '#10b981';
            mockCtx.beginPath();
            mockCtx.arc(60, 65, 5, 0, 2*Math.PI);
            mockCtx.arc(90, 65, 5, 0, 2*Math.PI);
            mockCtx.fill();
            mockCtx.strokeStyle = '#10b981';
            mockCtx.lineWidth = 4;
            mockCtx.beginPath();
            mockCtx.arc(75, 75, 25, 0.1 * Math.PI, 0.9 * Math.PI);
            mockCtx.stroke();
            
            const mockAvatarDataURL = mockCanvas.toDataURL();
            myProfilePic = mockAvatarDataURL;
            
            const currentProfile = JSON.parse(localStorage.getItem(_profileKey()) || '{}');
            currentProfile.profilePic = mockAvatarDataURL;
            localStorage.setItem(_profileKey(), JSON.stringify(currentProfile));
            
            handleScanSuccess("Face ID registered successfully!");
        }
    }, 150);
}

// Settings modal operations
function openSettings() {
    if (settingsModal) {
        settingsModal.classList.add('open');
        if (typeof _closeRoomConversation === 'function') _closeRoomConversation();
        updateSettingsUI();
        renderChatHistoryInSettings();
        _initSettingsEnhancements();
    }
}

function closeSettings() {
    if (settingsModal) {
        settingsModal.classList.remove('open');
    }
    stopFaceScanFlow();
    if (settingsScanContainer) settingsScanContainer.classList.add('hidden');
}

function updateSettingsUI() {
    const rawProfile = localStorage.getItem(_profileKey());
    let nickname = "Not Logged In";
    let profilePic = null;
    
    if (myNickname) {
        nickname = myNickname;
        profilePic = myProfilePic;
    } else if (rawProfile) {
        const profile = JSON.parse(rawProfile);
        nickname = profile.nickname || "User";
        profilePic = profile.profilePic;
    }
    
    if (settingsNickname) settingsNickname.textContent = nickname;
    
    const settingsAvatarImg = document.getElementById('settings-avatar-img');
    const settingsAvatarPlaceholder = document.getElementById('settings-avatar-placeholder');
    
    if (profilePic && settingsAvatarImg && settingsAvatarPlaceholder) {
        settingsAvatarImg.src = profilePic;
        settingsAvatarImg.classList.remove('hidden');
        settingsAvatarPlaceholder.classList.add('hidden');
    } else if (settingsAvatarImg && settingsAvatarPlaceholder) {
        settingsAvatarImg.classList.add('hidden');
        settingsAvatarPlaceholder.classList.remove('hidden');
    }
    
    // Check for real neural-net descriptor first, fall back to legacy key
    const hasFace = localStorage.getItem('piktalk_face_descriptor') || localStorage.getItem('piktalk_face_signature');
    if (hasFace) {
        if (settingsBioStatus) {
            settingsBioStatus.className = 'biometric-value status-registered';
            settingsBioStatus.innerHTML = '<i class="fas fa-circle-check"></i> Face Registered';
        }
        if (settingsRemoveFaceBtn) settingsRemoveFaceBtn.classList.remove('hidden');
    } else {
        if (settingsBioStatus) {
            settingsBioStatus.className = 'biometric-value status-unregistered';
            settingsBioStatus.innerHTML = '<i class="fas fa-circle-xmark"></i> Unregistered';
        }
        if (settingsRemoveFaceBtn) settingsRemoveFaceBtn.classList.add('hidden');
    }
}

function removeFaceCredentials() {
    if (confirm("Are you sure you want to remove your Face ID profile? This will delete your stored biometrics and nickname.")) {
        localStorage.removeItem('piktalk_face_descriptor');  // new neural-net key
        localStorage.removeItem('piktalk_face_signature');   // legacy key
        // Remove the per-face profile and local/server biometric entry too
        const faceId = localStorage.getItem('piktalk_face_userid');
        if (faceId) {
            localStorage.removeItem(`piktalk_profile_${faceId}`);
            try {
                const filtered = getRegisteredUsers().filter(u => u.faceUserId !== faceId);
                _safeLocalSet('piktalk_users', JSON.stringify(filtered));
            } catch(e) {}
            try {
                fetch('/api/face/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ faceUserId: faceId })
                }).catch(() => {});
            } catch(e) {}
        }
        localStorage.removeItem('piktalk_profile_guest');
        localStorage.removeItem('piktalk_face_userid');
        myNickname   = '';
        myProfilePic = '';

        if (avatarPreviewImg)  avatarPreviewImg.classList.add('hidden');
        if (avatarPreviewIcon) avatarPreviewIcon.classList.remove('hidden');
        if (nicknameInput)     nicknameInput.value = '';

        updateSettingsUI();
        alert("Face ID credentials removed successfully.");
    }
}

function startSettingsFaceRegistration() {
    if (!settingsScanContainer) return;

    // Stop any currently running scan first
    stopFaceScanFlow();

    // Re-query elements in case they weren't ready at init time
    settingsVideo  = document.getElementById('settings-video');
    settingsCanvas = document.getElementById('settings-canvas');
    settingsScanStatus = document.getElementById('settings-scan-status');

    // Show the scanner container
    settingsScanContainer.classList.remove('hidden');

    if (settingsScanStatus) {
        settingsScanStatus.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Starting camera...';
    }

    // Hide and reset nickname form for fresh scan
    if (settingsNicknameForm) settingsNicknameForm.classList.add('hidden');
    if (settingsNicknameInput) settingsNicknameInput.value = '';
    if (settingsScanStatus) settingsScanStatus.style.color = '';

    // Invoke synchronously inside user tap gesture so mobile Safari/Chrome grants camera & autoplay cleanly
    startFaceScanFlow(true, false);
}

function saveSettingsNickname() {
    const newName = settingsNicknameInput ? settingsNicknameInput.value.trim() : '';
    if (!newName) {
        if (settingsNicknameInput) {
            settingsNicknameInput.focus();
            settingsNicknameInput.style.borderColor = 'var(--danger)';
            setTimeout(() => { settingsNicknameInput.style.borderColor = ''; }, 1500);
        }
        return;
    }

    // Save to localStorage profile
    const profile = JSON.parse(localStorage.getItem(_profileKey()) || '{}');
    saveProfileLocally(newName, profile.profilePic || myProfilePic);

    // Update live session nickname if user is already in chat
    myNickname = newName;

    // Hide scanner and name form, refresh settings panel
    if (settingsScanContainer) settingsScanContainer.classList.add('hidden');
    if (settingsNicknameForm) settingsNicknameForm.classList.add('hidden');

    // Show a brief success flash on the save button
    if (settingsSaveNameBtn) {
        const origHTML = settingsSaveNameBtn.innerHTML;
        settingsSaveNameBtn.innerHTML = '<i class="fas fa-circle-check"></i> Saved!';
        settingsSaveNameBtn.disabled = true;
        setTimeout(() => {
            settingsSaveNameBtn.innerHTML = origHTML;
            settingsSaveNameBtn.disabled = false;
            updateSettingsUI();
        }, 1000);
    } else {
        updateSettingsUI();
    }
}

// ═══════════════════════════════════════════════════════════════
// FACE ID VERIFICATION BYPASS (Phone Modal Disabled)
// ═══════════════════════════════════════════════════════════════
function getFaceUserId() {
    return localStorage.getItem('piktalk_face_userid') || null;
}

function showPhoneModal(onVerified) {
    // Phone verification is removed; immediately proceed to Face ID setup/scan
    onVerified();
}

// ═══════════════════════════════════════════════════════════════
// CHAT HISTORY PER FACE ID
// ═══════════════════════════════════════════════════════════════
const HISTORY_MAX = 200; // max messages to store per room

function getDeviceLabel() {
    const isMobileDevice = ('ontouchstart' in window || navigator.maxTouchPoints > 0 || window.innerWidth <= 768);
    return isMobileDevice ? 'Mobile' : 'Pc';
}

function _historyKey(faceUserId, roomID) {
    return `piktalk_history_${faceUserId}_${roomID}`;
}

function saveMsgToHistory(data) {
    const faceUserId = getFaceUserId() || 'user';
    if (!faceUserId || !currentRoomID) return;
    // Only save text messages (skip large images/audio to save space)
    if (data.image || data.audio) return;
    try {
        const key = _historyKey(faceUserId, currentRoomID);
        const existing = JSON.parse(localStorage.getItem(key) || '[]');
        const entry = {
            msgId: data.msgId || data.messageId || ('hist_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
            nickname: data.nickname || 'Anonymous',
            text: data.message || '',
            time: data.time || new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}),
            profilePic: null, // don't store profile pics (large)
            isMine: data.id === (socket && socket.id),
            device: getDeviceLabel()
        };
        existing.push(entry);
        // Keep only last HISTORY_MAX messages
        if (existing.length > HISTORY_MAX) existing.splice(0, existing.length - HISTORY_MAX);
        localStorage.setItem(key, JSON.stringify(existing));
    } catch(e) { /* storage full or blocked */ }
}

function loadAndRenderHistory(roomID) {
    const faceUserId = getFaceUserId() || 'user';
    if (!faceUserId || !roomID) return;
    try {
        const key = _historyKey(faceUserId, roomID);
        const msgs = JSON.parse(localStorage.getItem(key) || '[]');
        if (!msgs.length) return;
        if (!messagesContainer) return;
        // Add a separator
        const sep = document.createElement('div');
        sep.style.cssText = 'text-align:center;color:var(--text-muted);font-size:0.75rem;padding:8px 0;opacity:0.6;';
        sep.textContent = `— ${msgs.length} messages from history —`;
        messagesContainer.appendChild(sep);
        msgs.forEach(msg => {
            const isMine = msg.isMine || (msg.nickname && myNickname && msg.nickname.trim().toLowerCase() === myNickname.trim().toLowerCase());
            const bubble = document.createElement('div');
            bubble.className = `message ${isMine ? 'sent' : 'received'} history-msg`;
            bubble.style.opacity = '0.75';
            bubble.innerHTML = `
                <div class="message-bubble">
                    ${!isMine ? `<span class="message-name">${msg.nickname}</span>` : ''}
                    <div class="message-text">${escapeHtml(msg.text)}</div>
                    <div class="message-time">${msg.time}</div>
                </div>`;
            messagesContainer.appendChild(bubble);
        });
        // Separator after history
        const sep2 = document.createElement('div');
        sep2.style.cssText = 'text-align:center;color:var(--text-muted);font-size:0.75rem;padding:8px 0;opacity:0.6;';
        sep2.textContent = '— Live messages —';
        messagesContainer.appendChild(sep2);
        scrollToBottom(false);
        setTimeout(() => scrollToBottom(false), 50);
    } catch(e) { /* ignore */ }
}

function getAllHistoryRooms() {
    const roomsMap = new Map();
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('piktalk_history_')) {
            const parts = k.split('_');
            const roomID = parts[parts.length - 1];
            try {
                const msgs = JSON.parse(localStorage.getItem(k) || '[]');
                if (msgs.length > 0) {
                    const existing = roomsMap.get(roomID) || { count: 0, last: null, key: k };
                    const lastMsg = msgs[msgs.length - 1];
                    roomsMap.set(roomID, {
                        roomID: roomID,
                        count: Math.max(existing.count, msgs.length),
                        last: lastMsg || existing.last,
                        key: k
                    });
                }
            } catch(e) {}
        }
    }
    const rooms = Array.from(roomsMap.values());
    return rooms.sort((a, b) => b.count - a.count);
}

function clearRoomHistory(roomID) {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('piktalk_history_') && k.endsWith(`_${roomID}`)) {
            keysToRemove.push(k);
        }
    }
    keysToRemove.forEach(k => localStorage.removeItem(k));
}

function clearAllHistory() {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('piktalk_history_')) {
            keysToRemove.push(k);
        }
    }
    keysToRemove.forEach(k => localStorage.removeItem(k));
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ═══════════════════════════════════════════════════════════════
// SETTINGS ENHANCEMENTS: THEME TOGGLE + HISTORY
// ═══════════════════════════════════════════════════════════════
function renderChatHistoryInSettings() {
    const listEl = document.getElementById('settings-history-list');
    if (!listEl) return;
    const rooms = getAllHistoryRooms();
    if (!rooms.length) {
        listEl.innerHTML = `<div class="settings-history-empty"><i class="fas fa-message-slash"></i><p>No chat history yet</p></div>`;
        return;
    }
    const currentDeviceTag = getDeviceLabel();
    listEl.innerHTML = rooms.map(r => {
        const roomDevice = (r.last && r.last.device) ? r.last.device : currentDeviceTag;
        const deviceIcon = roomDevice === 'Mobile' ? 'fa-mobile-screen-button' : 'fa-desktop';
        return `
        <div class="history-room-row" onclick="window._showRoomConversation('${escapeHtml(r.roomID)}')">
            <div class="history-room-icon"><i class="fas fa-comments"></i></div>
            <div class="history-room-info">
                <div class="history-room-id">${escapeHtml(r.roomID)}</div>
                <div class="history-room-meta">${r.count} messages${r.last ? ' · ' + (r.last.text || '').substring(0,24) : ''}</div>
            </div>
            <span class="history-device-tag"><i class="fas ${deviceIcon}"></i> ${roomDevice}</span>
            <button class="history-room-clear" onclick="event.stopPropagation(); window._clearRoomHistoryFromUI('${escapeHtml(r.roomID)}')">
                <i class="fas fa-trash"></i>
            </button>
        </div>
    `}).join('');
}

window._clearRoomHistoryFromUI = function(roomID) {
    clearRoomHistory(roomID);
    renderChatHistoryInSettings();
};

window._showRoomConversation = function(roomID) {
    const detailEl = document.getElementById('settings-conversation-detail');
    const msgContainer = document.getElementById('settings-conv-messages');
    const roomIdEl = document.getElementById('settings-conv-room-id');
    const msgCountEl = document.getElementById('settings-conv-message-count');
    const joinBtn = document.getElementById('settings-conv-join-btn');
    const backBtn = document.getElementById('settings-conv-back-btn');
    
    if (!detailEl || !msgContainer) return;
    
    // Set headers
    if (roomIdEl) roomIdEl.textContent = `Room: ${roomID}`;
    
    // Load messages across keys for this room
    let msgs = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('piktalk_history_') && k.endsWith(`_${roomID}`)) {
            try {
                const parsed = JSON.parse(localStorage.getItem(k) || '[]');
                if (parsed.length > msgs.length) msgs = parsed;
            } catch(e) {}
        }
    }
    
    if (msgCountEl) msgCountEl.textContent = `${msgs.length} messages`;
    
    // Render messages in chat-room style
    if (msgs.length === 0) {
        msgContainer.innerHTML = `<div class="settings-history-empty"><i class="fas fa-comments-slash"></i><p>No messages stored</p></div>`;
    } else {
        msgContainer.innerHTML = msgs.map((m, i) => {
            const isMine = m.isMine || (m.nickname && myNickname && m.nickname.trim().toLowerCase() === myNickname.trim().toLowerCase());
            const side = isMine ? 'sent' : 'received';
            const nameColor = isMine ? 'var(--text-muted)' : getNicknameColor(m.nickname);
            const avatarHtml = isMine ? '' : getAvatar(m.nickname, null);
            
            const senderInfo = !isMine ? `
                <div class="message-info">
                    <span class="sender-name" style="color: ${nameColor}">${escapeHtml(m.nickname || 'Unknown')}</span>
                </div>` : '';
                
            return `
                <div class="message ${side}" style="animation: none; max-width: 82%;">
                    ${senderInfo}
                    <div class="message-content">
                        ${avatarHtml}
                        <div class="bubble-wrapper">
                            <div class="bubble">
                                <span class="bubble-text">${escapeHtml(m.text)}</span>
                                <span class="bubble-timestamp">${m.time || ''}</span>
                            </div>
                        </div>
                    </div>
                </div>`;
        }).join('');
    }
    
    // Bind device label action ("Mobile" on phone, "Pc" on PC)
    const currentDeviceLabel = getDeviceLabel();
    const deviceIconClass = currentDeviceLabel === 'Mobile' ? 'fa-mobile-screen-button' : 'fa-desktop';
    if (joinBtn) {
        joinBtn.innerHTML = `<i class="fas ${deviceIconClass}"></i> ${currentDeviceLabel}`;
        joinBtn.onclick = () => {
            window.location.hash = roomID;
            if (settingsModal) settingsModal.classList.remove('open');
            if (typeof handleRouting === 'function') handleRouting();
        };
    }
    
    // Bind back action
    if (backBtn) {
        backBtn.onclick = () => {
            _closeRoomConversation();
        };
    }
    
    // Show conversation detail panel (it absolutely overlays the entire modal)
    detailEl.classList.remove('hidden');
    
    // Scroll messages to bottom
    setTimeout(() => {
        msgContainer.scrollTop = msgContainer.scrollHeight;
    }, 50);
};

function _closeRoomConversation() {
    const detailEl = document.getElementById('settings-conversation-detail');
    if (!detailEl) return;
    
    // Hide the conversation panel (settings-body content is always visible behind it)
    detailEl.classList.add('hidden');
    
    // Refresh history room list
    renderChatHistoryInSettings();
}

let _settingsEnhancementsInitialized = false;

function syncSettingsTheme() {
    const settingsThemeToggle = document.getElementById('settings-theme-toggle');
    const themeLabel = document.getElementById('theme-label');
    const isLight = document.body.classList.contains('light-mode');
    if (settingsThemeToggle) settingsThemeToggle.checked = isLight;
    if (themeLabel) themeLabel.textContent = isLight ? 'Light Mode' : 'Dark Mode';
}

function _initSettingsEnhancements() {
    if (_settingsEnhancementsInitialized) {
        syncSettingsTheme();
        const phoneEl = document.getElementById('settings-phone');
        if (phoneEl) {
            const faceId = getFaceUserId();
            phoneEl.textContent = faceId ? faceId.substring(0, 16) + '...' : 'Not registered';
        }
        return;
    }
    _settingsEnhancementsInitialized = true;

    // Theme toggle in settings
    const settingsThemeToggle = document.getElementById('settings-theme-toggle');
    syncSettingsTheme();

    if (settingsThemeToggle) {
        settingsThemeToggle.addEventListener('change', () => {
            if (typeof toggleTheme === 'function') toggleTheme();
            setTimeout(syncSettingsTheme, 50);
        });
    }

    // Sound toggle in settings
    const settingsSoundToggle = document.getElementById('settings-sound-toggle');
    const soundLabel = document.getElementById('sound-label');
    const soundIcon = document.getElementById('sound-icon-indicator');

    function syncSettingsSound() {
        const isEnabled = SoundManager.isSoundEnabled();
        if (settingsSoundToggle) settingsSoundToggle.checked = isEnabled;
        if (soundLabel) soundLabel.textContent = isEnabled ? 'Sound On' : 'Muted';
        if (soundIcon) soundIcon.className = isEnabled ? 'fas fa-volume-high' : 'fas fa-volume-xmark';
    }
    syncSettingsSound();

    if (settingsSoundToggle) {
        settingsSoundToggle.addEventListener('change', () => {
            SoundManager.setSoundEnabled(settingsSoundToggle.checked);
            syncSettingsSound();
        });
    }

    // Clear all history button
    const clearAllBtn = document.getElementById('settings-clear-all-history-btn');
    if (clearAllBtn) {
        addFastClickListener(clearAllBtn, () => {
            if (confirm('Clear all chat history for this Face ID?')) {
                clearAllHistory();
                renderChatHistoryInSettings();
            }
        });
    }

    // Show biometric ID in settings
    const phoneEl = document.getElementById('settings-phone');
    if (phoneEl) {
        const faceId = getFaceUserId();
        phoneEl.textContent = faceId ? faceId.substring(0, 16) + '...' : 'Not registered';
    }
}

// One-time migration of old face profile to the new database
function migrateOldFaceProfile() {
    try {
        const hasUsers = localStorage.getItem('piktalk_users');
        if (!hasUsers) {
            const oldDescRaw = localStorage.getItem('piktalk_face_descriptor');
            if (oldDescRaw) {
                const oldDesc = JSON.parse(oldDescRaw);
                const oldProfileRaw = localStorage.getItem('piktalk_profile');
                let oldNickname = '';
                let oldProfilePic = null;
                if (oldProfileRaw) {
                    const oldProfile = JSON.parse(oldProfileRaw);
                    oldNickname = oldProfile.nickname || '';
                    oldProfilePic = oldProfile.profilePic || null;
                }
                const oldFaceUserId = localStorage.getItem('piktalk_face_userid') || ('u-face-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
                
                // Save to new database
                saveUserInDatabase(oldFaceUserId, oldDesc, oldNickname, oldProfilePic);
                localStorage.setItem('piktalk_face_userid', oldFaceUserId);
                
                // Save profile under new key
                localStorage.setItem(`piktalk_profile_${oldFaceUserId}`, JSON.stringify({
                    nickname: oldNickname,
                    profilePic: oldProfilePic
                }));
                console.log('[FaceID] Migrated old face profile to new multi-user database successfully ✓');
            }
        }
    } catch(e) {
        console.warn('[FaceID] Migration failed:', e);
    }
}

// Initialize settings enhancements on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
    migrateOldFaceProfile();
    _initSettingsEnhancements();
});

// Idle background preload of face AI models
(function _idleFacePreload() {
    const doPreload = () => {
        if (typeof loadFaceModels === 'function') loadFaceModels();
    };
    if (document.readyState === 'complete') {
        if ('requestIdleCallback' in window) {
            requestIdleCallback(doPreload, { timeout: 4000 });
        } else {
            setTimeout(doPreload, 1500);
        }
    } else {
        window.addEventListener('load', () => {
            if ('requestIdleCallback' in window) {
                requestIdleCallback(doPreload, { timeout: 4000 });
            } else {
                setTimeout(doPreload, 1500);
            }
        }, { once: true });
    }
})();
