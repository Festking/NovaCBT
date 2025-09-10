/* ===========================
   NovaCBT — script.js
   Face detection + Exam handling 
=========================== */

/* --------- Config --------- */
const CONFIG = {
  CONF_MIN: 40,            // detection confidence threshold
  DETECT_FPS: 120,         // ms between detections
  NOFACE_HOLD_MS: 5000,    // time before logging a no-face event
};

/* --------- DOM refs --------- */
const video = document.getElementById('video');
const overlay = document.getElementById('overlay');
const ctx = overlay.getContext('2d');
const statusEl = document.getElementById('status');
const meterFill = document.getElementById('meterFill');
const proceedBtn = document.getElementById('proceedBtn');
const faceCard = document.getElementById('faceCard');

const examCard = document.getElementById('examCard');
const examTitle = document.getElementById('examTitle');
const proctorState = document.getElementById('proctorState');
const timerChip = document.getElementById('timerChip');
const faceChip = document.getElementById('faceChip');
const logEl = document.getElementById('log');

const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const submitBtn = document.getElementById('submitBtn');
const exportBtn = document.getElementById('exportBtn');
const downloadBtn = document.getElementById('downloadBtn');
const clearLogBtn = document.getElementById('clearLogBtn');
const optBox = document.getElementById('optBox');
const qTxt = document.getElementById('qTxt');
const logoutBtn = document.getElementById('logoutBtn');
let audit = [];
let examStartTime = null; // track when exam started

function attachLogoutHandlers() {
  const logoutBtns = document.querySelectorAll('.logoutBtn'); // use a class for all logout buttons
  logoutBtns.forEach(btn => {
    btn.onclick = () => {
      // Clear all session/local data
      localStorage.removeItem("candidateName");
      localStorage.removeItem("courseCode");
      localStorage.removeItem("novacbt_state_v1");
      localStorage.removeItem("novacbt_audit_v1");

      // Redirect to login
      window.location.href = "index.html";
    };
  });
}

// Call this once DOM is ready
window.addEventListener('load', () => {
  attachLogoutHandlers();
});

// Termination screen
const terminatedCard = document.getElementById('terminatedCard');
const terminatedReasonEl = document.getElementById('terminatedReason');

/* --------- State --------- */
let blazeModel = null;
let NativeFD = null;
let lastFaceAt = 0;
let lastConf = 0;
let examActive = false;
let examTimer = null;
let examSecondsLeft = 60 * 10; // default 10 minutes
let faceMisses = 0; // count no-face strikes
let lastLoggedFaceMiss = 0; // track grouped face misses

/* --------- Sample Exam --------- */
const SAMPLE = {
  code: "CSC 422",
  title: "CSC 422 - Sample Paper",
  seconds: 10 * 60,
  items: [
    { 
      q: "What is 2 + 2?", 
      opts: ["3", "4", "5", "22"], 
      a: 1 
    },
    { 
      q: "Which API accesses webcam?", 
      opts: ["ServiceWorker", "getUserMedia()", "WebSocket", "LocalStorage"], 
      a: 1 
    },
    { 
      q: "Which event indicates tab switch?", 
      opts: ["resize", "visibilitychange", "mousemove", "input"], 
      a: 1 
    },
    { 
      q: "Whose project is this?", 
      opts: ["John", "Mary", "Festus", "Chidi"], 
      a: 2 // Festus
    },
    { 
      q: "Which language is primarily used for web styling?", 
      opts: ["HTML", "CSS", "Python", "Java"], 
      a: 1 // CSS
    }
  ]
};


let questions = [];
let answers = [];
let qIndex = 0;

/* --------- Utilities --------- */

// Improved log: groups consecutive face misses
function log(msg, level = 'info', isFaceMiss = false) {
  const time = new Date().toLocaleTimeString();
  const div = document.createElement('div');
  div.className = 'log-entry ' + level;

  // Emoji for quick scanning 
  let icon = 'ℹ️';
  if (level === 'warn') icon = '⚠️';
  if (level === 'bad') icon = '❌';

  // Group face misses if consecutive
  if (isFaceMiss && level === 'bad') {
    if (lastLoggedFaceMiss + 1 === faceMisses) {
      // Remove previous individual log
      const firstLog = logEl.querySelector('.log-entry.bad');
      if (firstLog) firstLog.remove();
      msg = `Face not detected ×${faceMisses}`;
    }
    lastLoggedFaceMiss = faceMisses;
  }

  div.innerHTML = `<span class="log-time">[${time}]</span> <span class="log-icon">${icon}</span> <span class="log-msg">${msg}</span>`;

  logEl.prepend(div); // newest on top
  saveAudit({ t: Date.now(), level, msg });
}

function downloadJSON(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Persistence ---------- */
const STORE = 'novacbt_state_v1';
function saveLocal() {
  const payload = { answers, qIndex, examActive, examSecondsLeft };
  localStorage.setItem(STORE, JSON.stringify(payload));
}
function loadLocal() {
  try {
    const raw = localStorage.getItem(STORE);
    if (!raw) return;
    const p = JSON.parse(raw);
    answers = p.answers || answers;
    qIndex = p.qIndex || qIndex;
    examSecondsLeft = p.examSecondsLeft || examSecondsLeft;
  } catch (e) {}
}

/* ---------- Audit log ---------- */
const AUDIT_KEY = 'novacbt_audit_v1';
function saveAudit(entry) {
  try {
    const raw = localStorage.getItem(AUDIT_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    arr.unshift(entry);
    localStorage.setItem(AUDIT_KEY, JSON.stringify(arr.slice(0, 200)));
  } catch (e) {}
}
function getAudit() {
  try {
    const raw = localStorage.getItem(AUDIT_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) { return []; }
}

/* ---------- Face detection ---------- */
function hasNativeFD(){ return 'FaceDetector' in window; }
function getFD(){
  if (!NativeFD && hasNativeFD()){
    try{ NativeFD = new FaceDetector({fastMode:true, maxDetectedFaces:5}); }catch{}
  }
  return NativeFD;
}
async function loadBlaze(){ if(!blazeModel){ blazeModel = await blazeface.load(); } return blazeModel; }

async function detectFaces(videoEl){
  try {
    const fd = getFD();
    if (fd) {
      const res = await fd.detect(videoEl);
      if (res && res.length) {
        return { count: res.length, conf: 95, boxes: res.map(f => ({ x: f.boundingBox.x, y: f.boundingBox.y, w: f.boundingBox.width, h: f.boundingBox.height })) };
      }
    }

    const model = await loadBlaze();
    const preds = await model.estimateFaces(videoEl, false, true);
    if (preds && preds.length) {
      const p = preds[0];
      const conf = Math.round((p.probability?.[0] || 0.8) * 100);
      const [x1, y1] = p.topLeft;
      const [x2, y2] = p.bottomRight;
      return { count: preds.length, conf, boxes: [{ x: x1, y: y1, w: x2 - x1, h: y2 - y1 }] };
    }
    return { count: 0, conf: 0, boxes: [] };
  } catch (err) {
    console.error('detectFaces error', err);
    return { count: 0, conf: 0, boxes: [] };
  }
}

/* ---------- Draw helper ---------- */
function drawBoxes(boxes, ok) {
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.strokeStyle = ok ? '#10b981' : '#f59e0b';
  ctx.lineWidth = 3;
  boxes.forEach(b => {
    ctx.strokeRect(b.x, b.y, b.w, b.h);
  });
}

/* ---------- Detection loop ---------- */
let detectHandle = null;
async function detectionLoop() {
  if (!video.videoWidth) {
    detectHandle = setTimeout(detectionLoop, CONFIG.DETECT_FPS);
    return;
  }

  const res = await detectFaces(video);
  const faceNow = (res.count >= 1 && res.conf >= CONFIG.CONF_MIN);

  if (faceNow) {
    lastFaceAt = performance.now();
    lastConf = res.conf;
    faceMisses = 0;
    faceChip.textContent = `Face: ✅ (${res.conf}%)`;
    faceChip.classList.remove('bad');
  } else {
    faceMisses++;
    faceChip.textContent = `Face: ❌ (${faceMisses})`;
    faceChip.classList.add('bad');
    log(`Face not detected`, 'bad', true); // grouped logging

    if (examActive && faceMisses >= 3) {
      log('Exam terminated: Face not detected 3 times', 'bad');
      endExam(
        'Your exam has been terminated because your face was not in view 3 times. ' +
        'Your answers so far have been recorded, but due to disobeying rules, the exam is terminated.',
        true
      );
      return;
    }
  }

  const facePresent = faceNow || (performance.now() - lastFaceAt < 1500);
  statusEl.textContent = facePresent ? `✅ Face detected (${res.conf}%)` : '⌛ Waiting for face…';
  statusEl.style.color = facePresent ? '#0b845f' : '#c2410c';
  meterFill.style.width = facePresent ? `${Math.min(100, Math.max(20, res.conf||30))}%` : '0%';
  drawBoxes(res.boxes || [], facePresent);

  if (!examActive) {
    proceedBtn.disabled = !facePresent;
  }
  if (examActive) {
    proctorState.textContent = `Proctor: ${facePresent ? 'running (face present)' : 'running (no face)'}`;
  }

  detectHandle = setTimeout(detectionLoop, CONFIG.DETECT_FPS);
}

/* ---------- Camera start ---------- */
async function startCamera() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
    video.srcObject = s;
    await video.play();
    overlay.width = video.videoWidth || 640;
    overlay.height = video.videoHeight || 360;
    detectionLoop();
    log('Camera started');
  } catch (e) {
    console.error(e);
    statusEl.textContent = '❌ Cannot access camera';
    log('Camera access denied', 'bad');
  }
}


/* ---------- Proceed to exam ---------- */
proceedBtn.addEventListener('click', () => {
  if (proceedBtn.disabled) return;

  // Clear old log visually and in storage
  logEl.innerHTML = '';
  localStorage.removeItem(AUDIT_KEY);

  faceCard.classList.add('hidden');
  examCard.classList.remove('hidden');
  examTitle.textContent = SAMPLE.title;
  questions = SAMPLE.items.slice();
  answers = new Array(questions.length).fill(undefined);
  qIndex = 0;
  examSecondsLeft = SAMPLE.seconds;
  examActive = true;
  loadLocal();
  renderQuestion();
  startExamTimer();
  log(`Exam started: ${SAMPLE.code} by Candidate`);
});


/* ---------- Exam UI ---------- */
function renderQuestion() {
  const q = questions[qIndex];
  qTxt.textContent = `${qIndex + 1}) ${q.q}`;
  optBox.innerHTML = '';
  q.opts.forEach((opt, i) => {
    const d = document.createElement('div');
    d.className = 'opt' + (answers[qIndex] === i ? ' selected' : '');
    d.textContent = opt;
    d.onclick = () => {
      answers[qIndex] = i;
      saveLocal();
      renderQuestion();
    };
    optBox.appendChild(d);
  });
}
prevBtn.addEventListener('click', () => {
  qIndex = Math.max(0, qIndex - 1);
  renderQuestion();
});
nextBtn.addEventListener('click', () => {
  qIndex = Math.min(questions.length - 1, qIndex + 1);
  renderQuestion();
});

/* ---------- Timer ---------- */
function startExamTimer() {
  if (examTimer) clearInterval(examTimer);
  timerChip.textContent = formatHMS(examSecondsLeft);
  examTimer = setInterval(() => {
    examSecondsLeft--;
    timerChip.textContent = formatHMS(examSecondsLeft);
    if (examSecondsLeft <= 0) {
      clearInterval(examTimer);
      log('Time up — auto-submitting', 'warn');
      endExam('Time up (auto-submit)', false);
    }
  }, 1000);
}
function formatHMS(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map(n => String(n).padStart(2, '0')).join(':');
}

/* ---------- End Exam ---------- */
function endExam(reason = '', terminated = false) {
  examActive = false;
  if (examTimer) clearInterval(examTimer);
  log(`Exam ended: ${reason}`, terminated ? 'bad' : 'info');

  const got = score();
  const payload = {
    meta: { when: new Date().toISOString(), exam: SAMPLE.code },
    candidate: { name: candidateName },
    score: `${got}/${questions.length}`,
    answers, questions,
    audit: getAudit()
  };
  downloadJSON(`novacbt_result_${Date.now()}.json`, payload);

  // ✅ If exam is terminated (face missing / cheating etc.)
  if (terminated) {
    examCard.classList.add('hidden');
    faceCard.classList.add('hidden');
    completionCard.classList.add('hidden'); // hide completion if open
    terminatedCard.classList.remove('hidden');
    terminatedReasonEl.textContent = reason;
    return;
  }

  // ⏱ If it’s auto end (like time up), show completion instead
  examCard.classList.add('hidden');
  faceCard.classList.add('hidden'); // don’t bounce back to verify
  completionCard.classList.remove('hidden');

  document.getElementById("completionMessage").textContent =
    `${candidateName} has completed the exam (${reason}).`;
}

 // ===== Attach Logout Redirection =====
if (logoutBtn) {
  logoutBtn.onclick = () => {
    // Clear session/local data
    localStorage.removeItem("candidateName");
    localStorage.removeItem("courseCode");
    localStorage.removeItem("novacbt_state_v1");
    localStorage.removeItem("novacbt_audit_v1");

    // Redirect to login page
    window.location.href = "index.html";
  };
}

/* ---------- Scoring ---------- */
function score() {
  let s = 0;
  questions.forEach((q, i) => {
    if (answers[i] === q.a) s++;
  });
  return s;
}

/* ---------- Export / Clear Audit ---------- */
if (exportBtn) {
  exportBtn.addEventListener('click', () => {
    const payload = {
      meta: { 
        when: new Date().toISOString(),
        app: 'NovaCBT',
        candidate: candidateName,
        exam: courseCode
      },
      audit: getAudit()
    };
    
    const filename = `novacbt_audit_${candidateName.replace(/\s+/g, '_')}_${Date.now()}.json`;
    downloadJSON(filename, payload);
  });
}

if (typeof downloadBtn !== 'undefined' && downloadBtn) {
  downloadBtn.addEventListener('click', () => {
    const payload = {
      meta: { 
        when: new Date().toISOString(),
        app: 'NovaCBT',
        candidate: candidateName,
        exam: courseCode
      },
      audit: getAudit()
    };
    
    const filename = `novacbt_audit_${candidateName.replace(/\s+/g, '_')}_${Date.now()}.json`;
    downloadJSON(filename, payload);
  });
}

if (clearLogBtn) {
  clearLogBtn.addEventListener('click', () => {
    localStorage.removeItem(AUDIT_KEY);
    logEl.innerHTML = '';
    log('Audit log cleared', 'info');
  });
}


/* ---------- Init ---------- */
window.addEventListener('load', async () => {
  await startCamera();
  faceCard.classList.remove('hidden');
});

// ===== Login Data =====
const candidateName = localStorage.getItem("candidateName") || "Guest Candidate";
const courseCode = localStorage.getItem("courseCode") || "CSC 000";

// Update UI with candidate info
document.getElementById("candidateName").textContent = "Candidate: " + candidateName;
document.getElementById("courseCode").textContent = courseCode;

// ===== Submit Exam =====
submitBtn.addEventListener("click", (e) => {
  e.preventDefault();

  const confirmed = confirm("Are you sure you want to submit the exam?");
  if (!confirmed) return;

   // Stop the exam immediately
  examActive = false;
  if (examTimer) clearInterval(examTimer);
  
  // Calculate score
  const got = score();
  const total = questions.length;
  const percent = Math.round((got / total) * 100);

  // Time taken = total exam time - remaining
  const timeTaken = SAMPLE.seconds - examSecondsLeft;
  const h = Math.floor(timeTaken / 3600);
  const m = Math.floor((timeTaken % 3600) / 60);
  const s = timeTaken % 60;
  const formattedTime = [h, m, s].map(n => String(n).padStart(2, '0')).join(':');

  // Hide exam card
  document.getElementById("examCard").classList.add("hidden");

  // Show completion screen
  document.getElementById("completionCard").classList.remove("hidden");

  // Personalized message
  document.getElementById("completionMessage").textContent =
    `${candidateName} has successfully completed the exam for ${courseCode}.`;

  // Fill completion summary
  document.getElementById("candidateSummary").textContent = candidateName;
  document.getElementById("courseSummary").textContent = courseCode;
  document.getElementById("scoreSummary").textContent = `${got}/${total} (${percent}%)`;
  document.getElementById("timeSummary").textContent = formattedTime;

  // Save result JSON (optional)
  const payload = {
    meta: { when: new Date().toISOString(), exam: courseCode },
    candidate: { name: candidateName },
    score: `${got}/${total} (${percent}%)`,
    timeTaken: formattedTime,
    answers, questions,
    audit: getAudit()
  };
  downloadJSON(`novacbt_result_${Date.now()}.json`, payload);
});

