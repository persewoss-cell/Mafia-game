/* ============================================================
   마피아 게임 - app.js
   Firebase Firestore를 이용한 실시간 동기화 로직
   ============================================================ */

if (typeof firebase === "undefined") {
  if (window.showFatalError) {
    showFatalError("Firebase 라이브러리가 로드되지 않았습니다. 인터넷 연결 또는 네트워크 차단 설정을 확인해주세요.");
  }
  throw new Error("firebase SDK not loaded");
}
if (typeof firebaseConfig === "undefined" || firebaseConfig.apiKey === "YOUR_API_KEY") {
  if (window.showFatalError) {
    showFatalError("firebase-config.js에 실제 Firebase 프로젝트 값이 입력되지 않았습니다.");
  }
  throw new Error("firebaseConfig not set");
}

let db;
try {
  firebase.initializeApp(firebaseConfig);
  db = firebase.firestore();
} catch (err) {
  if (window.showFatalError) {
    showFatalError("Firebase 초기화에 실패했습니다: " + err.message);
  }
  throw err;
}

const $ = (id) => document.getElementById(id);

// 결과 발표(reveal) 화면에서 다음 단계로 자동으로 넘어가기까지 기다리는 시간.
const REVEAL_COUNTDOWN_MS = 10000;
// 경찰 전원이 조사를 마친 뒤, 조사 결과를 읽을 시간을 주고 다음 단계로 넘어가기까지 기다리는 시간.
const POLICE_RESULT_DELAY_MS = 7000;

// 게임 진행(투표 마감, 다음 단계 이동 등) 관련 쓰기는 이 락을 통해서만 실행한다.
// 자동 진행 타이머와 관리자의 수동 버튼 클릭이 동시에 눌려도 같은 단계가
// 두 번 처리되지 않도록 막아준다.
let adminActionBusy = false;
async function runAdminAction(fn) {
  if (adminActionBusy) return;
  adminActionBusy = true;
  try {
    await fn();
  } finally {
    adminActionBusy = false;
  }
}

/* ------------------------------------------------------------
   화면 전환
   ------------------------------------------------------------ */
function showScreen(id) {
  document.querySelectorAll(".screen").forEach((el) => el.classList.remove("active"));
  $(id).classList.add("active");
  const leaveBtn = $("btnLeaveTopRight");
  if (leaveBtn) leaveBtn.hidden = !(id === "screen-admin" || id === "screen-player");
  const endGameBtn = $("btnEndGameTopRight");
  if (endGameBtn) endGameBtn.hidden = id !== "screen-admin";
  if (id !== "screen-player") document.body.classList.remove("player-dead");

  // 브라우저 뒤로가기를 누르면 사이트를 벗어나지 않고 이전 화면으로 돌아가도록
  // 화면이 바뀔 때마다 히스토리에 기록해둔다. 이미 같은 화면이면 다시 쌓지 않는다.
  if (!history.state) {
    history.replaceState({ screen: id }, "", "#" + id);
  } else if (history.state.screen !== id) {
    history.pushState({ screen: id }, "", "#" + id);
  }
}

window.addEventListener("popstate", (e) => {
  const targetId = (e.state && e.state.screen) || "screen-home";
  const session = loadSession();

  if (targetId === "screen-admin" && session && session.role === "admin") {
    startAdminSession(session.code);
  } else if (targetId === "screen-player" && session && session.role === "player") {
    startPlayerSession(session.code, session.playerId);
  } else if (targetId === "screen-create") {
    enterCreateScreen();
  } else {
    showScreen(targetId);
  }
});

function setTheme(phase) {
  document.body.classList.toggle("theme-night", phase === "night");
}

/* ------------------------------------------------------------
   세션 저장 (새로고침해도 자동으로 다시 들어가도록)
   ------------------------------------------------------------ */
const SESSION_KEY = "mafiaGameSession";

function saveSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}
function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY));
  } catch (e) {
    return null;
  }
}
function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

/* ------------------------------------------------------------
   유틸
   ------------------------------------------------------------ */
function generateCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 기본 마피아 수: 약 8명당 1명(반올림, 최소 1명).
// 3~11명 1명, 12~19명 2명, 20~27명 3명, 28~35명 4명 ...
// (예전 규칙인 3명당 1명은 시뮬레이션에서 마피아 승률이 80~100%로 너무 높았다.)
function defaultMafiaCount(total) {
  return Math.max(1, Math.round(total / 8));
}

// 마피아가 시작하자마자 이기지 않도록, 마피아는 마피아가 아닌 사람보다 적어야 한다.
function maxMafiaCount(total) {
  return Math.max(1, Math.floor((total - 1) / 2));
}

// 관리자가 정한 마피아 수(없으면 기본값)를 인원에 맞게 1 ~ 최대치 사이로 맞춘다.
function resolveMafiaCount(total, mafiaSetting) {
  const wanted = Number.isInteger(mafiaSetting) ? mafiaSetting : defaultMafiaCount(total);
  return Math.min(Math.max(1, wanted), maxMafiaCount(total));
}

// 의사/경찰 수: 3~6명은 고정 배정, 7명부터는 의사 = floor((총원 - floor(총원/3))/5),
// 경찰 = round(의사/2). 마피아 수를 바꿔도 의사·경찰 수는 이 규칙 그대로 두고 시민 수만
// 달라진다. 자리가 모자라면 시민 → 경찰 → 의사 순으로 줄인다.
function computeRoleCounts(total, mafiaSetting) {
  const fixed = { 3: [1, 0], 4: [1, 1], 5: [1, 1], 6: [1, 1] };
  let doctorCount, policeCount;
  if (fixed[total]) {
    [doctorCount, policeCount] = fixed[total];
  } else {
    doctorCount = Math.floor((total - Math.floor(total / 3)) / 5);
    policeCount = Math.round(doctorCount / 2);
  }
  const mafiaCount = resolveMafiaCount(total, mafiaSetting);
  let citizenCount = total - mafiaCount - doctorCount - policeCount;
  while (citizenCount < 0 && policeCount > 0) { policeCount--; citizenCount++; }
  while (citizenCount < 0 && doctorCount > 0) { doctorCount--; citizenCount++; }
  return { mafiaCount, doctorCount, policeCount, citizenCount: Math.max(0, citizenCount) };
}

function roleLabel(role) {
  if (role === "mafia") return "마피아";
  if (role === "doctor") return "의사";
  if (role === "police") return "경찰";
  return "시민";
}
function roleEmoji(role) {
  if (role === "mafia") return "🔪";
  if (role === "doctor") return "💉";
  if (role === "police") return "🔍";
  return "🙂";
}

function aliveList(players) {
  return players.filter((p) => p.alive);
}
function countByRole(players, role) {
  return players.filter((p) => p.alive && p.role === role).length;
}

/* ------------------------------------------------------------
   홈 화면
   ------------------------------------------------------------ */
$("btnGoCreate").addEventListener("click", () => {
  enterCreateScreen();
});

function enterCreateScreen() {
  $("createError").textContent = "";
  $("inputMaxPlayers").value = "";
  $("inputAdminPin").value = "";
  $("reconnectError").textContent = "";
  $("inputReconnectCode").value = "";
  $("inputReconnectPin").value = "";
  // 이전에 게임을 한 번 만든 뒤에는 제출 버튼이 계속 비활성 상태로 남아있으므로,
  // 이 화면에 들어올 때마다 다시 눌러지도록 초기화한다.
  $("btnCreateGame").disabled = false;
  renderAdminOpenRoomsList();
  showScreen("screen-create");
}
$("btnGoJoin").addEventListener("click", () => enterJoinScreen());

function enterJoinScreen() {
  $("joinError").textContent = "";
  $("inputCode").value = "";
  $("inputName").value = "";
  // 이전에 참가에 성공한 뒤에는 제출 버튼이 계속 비활성 상태로 남아있으므로,
  // 이 화면에 들어올 때마다 다시 눌러지도록 초기화한다.
  $("btnJoinGame").disabled = false;
  renderOpenRoomsList();
  showScreen("screen-join");
}

// 방 목록을 최신순으로 가져온다. statuses를 주면 해당 상태만, 생략하면 상태와
// 상관없이 전체를 가져온다. 진행 중인 방은 참여 인원도 함께 보여줘야 하므로
// 참가자 수를 추가로 조회한다.
async function fetchRoomsList(limit = 10, statuses) {
  const query = statuses ? db.collection("games").where("status", "in", statuses) : db.collection("games");
  const snap = await query.get();
  const rooms = snap.docs
    .map((d) => d.data())
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))
    .slice(0, limit);

  await Promise.all(
    rooms.map(async (g) => {
      if (g.status !== "playing") return;
      try {
        const playersSnap = await db.collection("games").doc(g.code).collection("players").get();
        g.playerCount = playersSnap.size;
      } catch (e) {
        g.playerCount = null;
      }
    })
  );

  return rooms;
}

// 참가 화면용: 대기실·진행 중인 방뿐 아니라 아직 삭제되지 않고 남아있는
// 종료된(ended) 방도 함께 보여준다. 중간에 튕긴 참가자가 코드를 몰라도 다시
// 들어와서 결과 화면을 볼 수 있도록 하기 위함이다. 강제 종료(terminated)된
// 방은 들어가도 바로 홈으로 돌려보내지므로 목록에서 제외한다.
function fetchJoinableRooms(limit = 10) {
  return fetchRoomsList(limit, ["lobby", "playing", "ended"]);
}

// 관리자 화면용: 대기실/진행중/종료/강제종료 등 상태와 상관없이 만들어진 방 전체를 보여준다.
function fetchAllRoomsForAdmin(limit = 10) {
  return fetchRoomsList(limit);
}

// 방 목록의 한 줄에 들어갈 안내 문구.
function roomInfoText(g) {
  if (g.status === "playing") {
    const joined = g.playerCount === null || g.playerCount === undefined ? "?" : g.playerCount;
    return `🎮 진행중 · 참여 인원: ${joined}명/총 ${g.maxPlayers}명`;
  }
  if (g.status === "ended") return "🏁 종료됨";
  if (g.status === "terminated") return "🛑 강제 종료됨";
  return `최대 ${g.maxPlayers}명`; // lobby(대기실)
}

// cardId/listId에 열려있는 방 목록을 렌더링한다. 방을 누르면 onPick(code)가 호출된다.
// onDelete가 있으면(관리자 화면) 방마다 삭제(🗑️) 버튼도 함께 보여준다.
async function renderOpenRoomsInto(cardId, listId, fetchFn, onPick, onDelete) {
  const card = $(cardId);
  const list = $(listId);
  if (!card || !list) return;

  card.hidden = true;
  list.innerHTML = "";

  try {
    const rooms = await fetchFn();
    if (rooms.length === 0) return;

    card.hidden = false;
    list.innerHTML = rooms
      .map(
        (g) =>
          `<li class="open-room-item" data-code="${g.code}">
            ${onDelete ? `<button type="button" class="delete-room-btn" data-code="${g.code}" title="방 삭제">🗑️</button>` : ""}
            🔑 ${g.code}<br><span class="sub-text">${roomInfoText(g)}</span>
          </li>`
      )
      .join("");

    list.querySelectorAll(".open-room-item").forEach((item) => {
      item.addEventListener("click", () => onPick(item.dataset.code));
    });

    if (onDelete) {
      list.querySelectorAll(".delete-room-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          onDelete(btn.dataset.code);
        });
      });
    }
  } catch (err) {
    console.error(err);
    card.hidden = true;
  }
}

// 참가 화면: 방을 누르면 코드 입력란에 자동으로 채워진다. 대기실뿐 아니라
// 진행 중인 방도 보여줘서, 중간에 튕긴 참가자가 쉽게 다시 들어올 수 있게 한다.
function renderOpenRoomsList() {
  return renderOpenRoomsInto("openRoomsCard", "openRoomsList", fetchJoinableRooms, (code) => {
    $("inputCode").value = code;
    $("inputName").focus();
  });
}

// 관리자 화면: "최근에 만든 게임방"(이 브라우저 기록)과 달리, 다른 기기에서 만든
// 방을 포함해 대기실/진행중/종료 등 상태와 상관없이 전체 방을 보여준다(참가
// 화면과 동일한 목록 + 종료/강제종료된 방까지). 누르면 관리자 비밀번호를
// 입력해 재접속을 시도하고, 휴지통 버튼으로 방을 완전히 삭제할 수도 있다.
function renderAdminOpenRoomsList() {
  return renderOpenRoomsInto(
    "adminOpenRoomsCard",
    "adminOpenRoomsList",
    fetchAllRoomsForAdmin,
    (code) => {
      const pin = prompt(`${code}번 방 관리자 비밀번호(4자리)를 입력하세요.`);
      if (pin === null) return;
      attemptAdminReconnect(code, pin.trim(), null);
    },
    async (code) => {
      if (!confirm(`${code}번 방을 완전히 삭제하시겠습니까? 되돌릴 수 없습니다.`)) return;
      try {
        await deleteGameCompletely(code);
      } catch (err) {
        console.error(err);
        alert("방 삭제 중 오류가 발생했습니다: " + err.message);
        return;
      }
      renderAdminOpenRoomsList();
    }
  );
}
$("btnGoHowTo").addEventListener("click", () => showScreen("screen-howto"));
$("btnBackHome1").addEventListener("click", () => showScreen("screen-home"));
$("btnBackHome2").addEventListener("click", () => showScreen("screen-home"));
$("btnBackHome3").addEventListener("click", () => showScreen("screen-home"));

/* ------------------------------------------------------------
   게임 나가기 (화면 우측 상단 고정 버튼)
   ------------------------------------------------------------ */
$("btnLeaveTopRight").addEventListener("click", () => {
  const session = loadSession();
  const isAdmin = session && session.role === "admin";
  const msg = isAdmin
    ? "관리자가 나가면 자동 진행이 멈춰요. 게임에서 나가시겠어요? (게임 만들기 화면에서 코드+비밀번호로 다시 들어올 수 있어요)"
    : "게임에서 나가시겠어요? 같은 코드와 이름으로 다시 들어올 수 있어요.";
  if (!confirm(msg)) return;

  if (adminUnsubGame) adminUnsubGame();
  if (adminUnsubPlayers) adminUnsubPlayers();
  if (adminTickInterval) clearInterval(adminTickInterval);
  if (playerUnsubGame) playerUnsubGame();
  if (playerUnsubPlayers) playerUnsubPlayers();
  if (playerTickInterval) clearInterval(playerTickInterval);

  clearSession();
  showScreen("screen-home");
});

/* ------------------------------------------------------------
   화면 안에서 직접 그리는 확인창. 브라우저 기본 confirm()은 태블릿의
   키오스크/가이드 모드 등 일부 환경에서 막히거나 무시될 수 있어서,
   반드시 눌러야 하는 중요한 동작(게임 종료 등)은 이 방식을 쓴다.
   ------------------------------------------------------------ */
function showConfirmModal(message, onConfirm) {
  const overlay = $("modalOverlay");
  const box = $("modalBox");
  box.innerHTML = `
    <p style="font-weight:700; font-size:1.1rem; margin-bottom:20px;">${message}</p>
    <button class="big-btn" id="modalConfirmYes">확인</button>
    <button class="big-btn secondary" id="modalConfirmNo">취소</button>
  `;
  overlay.classList.add("active");
  $("modalConfirmYes").addEventListener("click", () => {
    overlay.classList.remove("active");
    onConfirm();
  });
  $("modalConfirmNo").addEventListener("click", () => {
    overlay.classList.remove("active");
  });
}

/* ------------------------------------------------------------
   게임 강제 종료 (관리자 전용, 나가기 버튼 옆 고정 버튼)
   누르면 이 게임방이 완전히 삭제되고, 모든 참가자는 onSnapshot이
   "게임을 찾을 수 없음"을 감지해 자동으로 홈 화면으로 돌아간다.
   ------------------------------------------------------------ */
$("btnEndGameTopRight").addEventListener("click", () => {
  const session = loadSession();
  if (!session || session.role !== "admin") return;
  showConfirmModal(
    "게임을 종료하면 이 게임방이 완전히 삭제되고, 모든 참가자가 자동으로 처음 화면으로 돌아갑니다. 계속하시겠습니까?",
    async () => {
      if (adminUnsubGame) adminUnsubGame();
      if (adminUnsubPlayers) adminUnsubPlayers();
      if (adminTickInterval) clearInterval(adminTickInterval);

      try {
        await deleteGameCompletely(session.code);
      } catch (err) {
        console.error(err);
        alert("게임 종료 중 오류가 발생했습니다: " + err.message);
        return;
      }
      clearSession();
      showScreen("screen-home");
    }
  );
});

/* ------------------------------------------------------------
   게임 생성 (관리자)
   ------------------------------------------------------------ */
$("formCreateGame").addEventListener("submit", async (e) => {
  e.preventDefault();
  const maxPlayers = parseInt($("inputMaxPlayers").value, 10);
  const pinRaw = $("inputAdminPin").value.trim();
  $("createError").textContent = "";

  if (!maxPlayers || maxPlayers < 3) {
    $("createError").textContent = "최소 3명 이상 입력해주세요.";
    return;
  }
  if (pinRaw && !/^\d{4}$/.test(pinRaw)) {
    $("createError").textContent = "관리자 비밀번호는 4자리 숫자로 입력해주세요 (비워두면 0000).";
    return;
  }
  const adminPin = pinRaw || "0000";

  $("btnCreateGame").disabled = true;
  try {
    let code;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateCode();
      const snap = await db.collection("games").doc(candidate).get();
      if (!snap.exists) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new Error("코드 생성에 실패했습니다. 다시 시도해주세요.");

    await db.collection("games").doc(code).set({
      code,
      maxPlayers,
      adminPin,
      status: "lobby", // lobby | playing | ended
      phase: "lobby", // lobby | day | night | ended
      daySubphase: null,
      nightSubphase: null,
      dayNumber: 0,
      votes: {},
      voteCandidates: [],
      voteRound: 1,
      lastDayResult: null,
      nightVotes: {},
      nightCandidates: [],
      nightRound: 1,
      mafiaTargetId: null,
      doctorVotes: {},
      policeCandidates: [],
      policeChecks: {},
      decoyVotes: {},
      lastNightResult: null,
      winner: null,
      winnerTrigger: null,
      revealDeadline: null,
      joinLocked: false, // 게임 시작 버튼을 누르는 순간부터 새 참가를 막는다
      mafiaCountSetting: null, // null이면 인원에 맞는 기본 마피아 수
      playerIds: [], // 게임 시작 때 역할을 받은 참가자 id 목록
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });

    saveSession({ code, role: "admin" });
    startAdminSession(code);
  } catch (err) {
    console.error(err);
    $("createError").textContent = "게임 생성 중 오류가 발생했습니다: " + err.message;
    $("btnCreateGame").disabled = false;
  }
});

/* ------------------------------------------------------------
   관리자 재접속 (코드로 직접 재접속)
   ------------------------------------------------------------ */
async function attemptAdminReconnect(code, pin, errorElId) {
  const setError = (msg) => {
    if (errorElId) $(errorElId).textContent = msg || "";
    else if (msg) alert(msg);
  };
  if (!/^\d{4}$/.test(code || "")) {
    setError("4자리 숫자 코드를 입력해주세요.");
    return;
  }
  if (!/^\d{4}$/.test(pin || "")) {
    setError("4자리 숫자 비밀번호를 입력해주세요.");
    return;
  }
  try {
    const snap = await db.collection("games").doc(code).get();
    if (!snap.exists) {
      setError("존재하지 않는 코드입니다.");
      return;
    }
    const game = snap.data();
    if (game.status === "terminated") {
      setError("관리자가 강제 종료한 게임입니다. 새 게임을 만들어주세요.");
      return;
    }
    const correctPin = game.adminPin || "0000";
    if (pin !== correctPin) {
      setError("비밀번호가 올바르지 않습니다.");
      return;
    }
    setError("");
    saveSession({ code, role: "admin" });
    startAdminSession(code);
  } catch (err) {
    console.error(err);
    setError("재접속 중 오류가 발생했습니다: " + err.message);
  }
}

$("formReconnectAdmin").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("inputReconnectCode").value.trim();
  const pin = $("inputReconnectPin").value.trim();
  attemptAdminReconnect(code, pin, "reconnectError");
});

/* ------------------------------------------------------------
   게임 참가 (플레이어)
   ------------------------------------------------------------ */
const NOT_JOINABLE_MSG =
  "이미 시작된 게임에는 새로 참가할 수 없습니다. 기존에 사용했던 이름으로 입력하면 다시 들어올 수 있어요.";
$("formJoinGame").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("inputCode").value.trim();
  const name = $("inputName").value.trim();
  $("joinError").textContent = "";

  if (!/^\d{4}$/.test(code)) {
    $("joinError").textContent = "4자리 숫자 코드를 입력해주세요.";
    return;
  }
  if (!name) {
    $("joinError").textContent = "이름을 입력해주세요.";
    return;
  }

  $("btnJoinGame").disabled = true;
  try {
    const gameRef = db.collection("games").doc(code);
    const gameSnap = await gameRef.get();
    if (!gameSnap.exists) {
      $("joinError").textContent = "존재하지 않는 코드입니다.";
      $("btnJoinGame").disabled = false;
      return;
    }
    const game = gameSnap.data();

    // 같은 코드+이름이면 예전에 참가했던 사람으로 보고 그대로 재접속시킨다
    // (게임이 이미 시작되었거나 끝났어도 재접속은 항상 허용).
    const existing = await gameRef.collection("players").where("name", "==", name).get();
    if (!existing.empty) {
      const existingDoc = existing.docs[0];
      saveSession({ code, role: "player", playerId: existingDoc.id, name });
      startPlayerSession(code, existingDoc.id);
      return;
    }

    if (game.status !== "lobby" || game.joinLocked) {
      $("joinError").textContent = NOT_JOINABLE_MSG;
      $("btnJoinGame").disabled = false;
      return;
    }

    // 게임 문서를 읽고 참가자를 추가하는 것을 하나의 트랜잭션으로 묶는다. 그 사이에 관리자가
    // 게임을 시작하면(joinLocked/status 변경) 트랜잭션이 다시 실행되어 참가가 거절된다.
    // 그래서 시작 버튼을 누르는 순간 끼어든 "역할 없는 참가자"가 생기지 않는다.
    const playerRef = gameRef.collection("players").doc();
    try {
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(gameRef);
        const g = fresh.exists ? fresh.data() : null;
        if (!g || g.status !== "lobby" || g.joinLocked) throw new Error(NOT_JOINABLE_MSG);
        tx.set(playerRef, {
          name,
          role: null,
          alive: true,
          joinedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
      });
    } catch (err) {
      if (err.message === NOT_JOINABLE_MSG) {
        $("joinError").textContent = NOT_JOINABLE_MSG;
        $("btnJoinGame").disabled = false;
        return;
      }
      throw err;
    }

    saveSession({ code, role: "player", playerId: playerRef.id, name });
    startPlayerSession(code, playerRef.id);
  } catch (err) {
    console.error(err);
    $("joinError").textContent = "참가 중 오류가 발생했습니다: " + err.message;
    $("btnJoinGame").disabled = false;
  }
});

/* ------------------------------------------------------------
   자동 재접속
   ------------------------------------------------------------ */
// startAdminSession/startPlayerSession이 쓰는 let 변수들이 아래쪽에서
// 선언되므로, 그 선언들이 모두 끝난 뒤(파일 맨 아래)에 실제로 호출한다.
function autoResume() {
  const session = loadSession();
  if (!session) {
    showScreen("screen-home");
    return;
  }
  if (session.role === "admin") {
    startAdminSession(session.code);
  } else if (session.role === "player") {
    startPlayerSession(session.code, session.playerId);
  } else {
    showScreen("screen-home");
  }
}

/* ============================================================
   관리자 세션
   ============================================================ */
let adminUnsubGame = null;
let adminUnsubPlayers = null;
let adminTickInterval = null;

// 관리자도 학생들과 함께 게임에 참여할 수 있으므로, 게임이 시작되면 화면을
// 검은 화면으로 가려둔다. "다음" 버튼을 눌러야 진행 상황이 보인다.
let adminScreenHidden = true;
let adminRerenderFn = null;

function startAdminSession(code) {
  showScreen("screen-admin");
  if (adminUnsubGame) adminUnsubGame();
  if (adminUnsubPlayers) adminUnsubPlayers();
  if (adminTickInterval) clearInterval(adminTickInterval);
  adminScreenHidden = true;

  let latestGame = null;
  let latestPlayers = [];

  const rerender = () => {
    if (!latestGame) return;
    const strays = new Set(strayPlayers(latestGame, latestPlayers).map((p) => p.id));
    renderAdmin(code, latestGame, latestPlayers.filter((p) => !strays.has(p.id)));
    maybeAutoAdvance();
  };
  adminRerenderFn = rerender;

  // 결과 발표(reveal) 화면의 카운트다운 숫자가 매초 줄어들도록 주기적으로 다시 그린다.
  adminTickInterval = setInterval(() => {
    if (!latestGame) return;
    const inCountdown =
      (latestGame.daySubphase === "reveal" ||
        latestGame.nightSubphase === "reveal" ||
        latestGame.nightSubphase === "police_vote") &&
      latestGame.revealDeadline;
    if (inCountdown) rerender();
  }, 1000);

  // 전원이 투표를 마치면 관리자가 마감 버튼을 누르지 않아도 자동으로 다음 단계로 넘어간다.
  function maybeAutoAdvance() {
    if (adminActionBusy) return;
    const game = latestGame;
    const players = latestPlayers;
    const alivePlayers = aliveList(players);

    let action = null;

    // 게임 시작 때 역할을 받지 않은 참가자(게임 도중 새 이름으로 끼어든 사람)는 지운다.
    // 이런 사람이 남아 있으면 투표 인원에 잘못 포함되어 진행이 멈추거나 승패가 틀어진다.
    const strays = strayPlayers(game, players);
    if (strays.length > 0) {
      runAdminAction(() =>
        Promise.all(strays.map((p) => gameRef(code).collection("players").doc(p.id).delete()))
      );
      return;
    }

    if (game.phase === "day" && (game.daySubphase === "vote" || game.daySubphase === "revote")) {
      const votedCount = Object.keys(game.votes || {}).length;
      if (alivePlayers.length > 0 && votedCount >= alivePlayers.length) {
        action = () => closeDayVote(code, game, players);
      }
    } else if (game.phase === "day" && game.daySubphase === "reveal") {
      if (game.revealDeadline && Date.now() >= game.revealDeadline) {
        action = () => goToNight(code, players);
      }
    } else if (game.phase === "night") {
      const aliveMafia = alivePlayers.filter((p) => p.role === "mafia");
      const aliveDoctors = alivePlayers.filter((p) => p.role === "doctor");
      const alivePolice = alivePlayers.filter((p) => p.role === "police");

      // 밤에는 실제 역할(마피아/의사/경찰)이 선택을 마치면, 가짜 투표를 하지 않은
      // 사람이 남아 있더라도 곧바로 다음 단계로 넘어간다.
      if (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") {
        const votedCount = Object.keys(game.nightVotes || {}).length;
        if (aliveMafia.length > 0 && votedCount >= aliveMafia.length) {
          action = () => closeMafiaVote(code, game, players);
        }
      } else if (game.nightSubphase === "doctor_vote") {
        const votedCount = Object.keys(game.doctorVotes || {}).length;
        if (aliveDoctors.length > 0 && votedCount >= aliveDoctors.length) {
          action = () => closeDoctorVote(code, game, players);
        }
      } else if (game.nightSubphase === "police_vote") {
        const votedCount = Object.keys(game.policeChecks || {}).length;
        const allDone = alivePolice.length > 0 && votedCount >= alivePolice.length;
        if (allDone && !game.revealDeadline) {
          // 전원 조사 완료: 결과를 읽을 시간을 준 뒤 자동으로 넘어간다.
          action = () => gameRef(code).update({ revealDeadline: Date.now() + POLICE_RESULT_DELAY_MS });
        } else if (allDone && game.revealDeadline && Date.now() >= game.revealDeadline) {
          action = () => closePolicePhase(code, game, players);
        }
      } else if (game.nightSubphase === "reveal") {
        if (game.revealDeadline && Date.now() >= game.revealDeadline) {
          action = () => goToDay(code, game, players);
        }
      }
    }

    if (!action) return;
    runAdminAction(action);
  }

  adminUnsubGame = db.collection("games").doc(code).onSnapshot((snap) => {
    if (!snap.exists) {
      alert("게임을 찾을 수 없습니다. 새 게임을 만들어주세요.");
      clearSession();
      showScreen("screen-home");
      return;
    }
    const data = snap.data();
    if (data.status === "terminated") {
      alert("게임이 종료되었습니다. 처음 화면으로 돌아갑니다.");
      if (adminUnsubGame) adminUnsubGame();
      if (adminUnsubPlayers) adminUnsubPlayers();
      if (adminTickInterval) clearInterval(adminTickInterval);
      clearSession();
      showScreen("screen-home");
      return;
    }
    latestGame = data;
    setTheme(latestGame.phase);
    rerender();
  });

  adminUnsubPlayers = db
    .collection("games")
    .doc(code)
    .collection("players")
    .orderBy("joinedAt", "asc")
    .onSnapshot((snap) => {
      latestPlayers = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      rerender();
    });
}

// 게임이 시작된 뒤 playerIds(시작 때 역할을 받은 사람)에 없는 참가자 목록.
// playerIds가 없는 예전 게임 문서에서는 아무도 지우지 않는다.
function strayPlayers(game, players) {
  if (game.status === "lobby" || !Array.isArray(game.playerIds) || game.playerIds.length === 0) return [];
  const ids = new Set(game.playerIds);
  return players.filter((p) => !ids.has(p.id));
}

function gameRef(code) {
  return db.collection("games").doc(code);
}

// 게임방과 그 안의 참가자 정보를 Firestore에서 완전히 삭제한다.
async function deleteGameCompletely(code) {
  const playersSnap = await gameRef(code).collection("players").get();
  const batch = db.batch();
  playersSnap.docs.forEach((doc) => batch.delete(doc.ref));
  batch.delete(gameRef(code));
  await batch.commit();
}

function renderAdmin(code, game, players) {
  const el = $("adminContent");
  const screenSection = $("screen-admin");
  if (screenSection) {
    screenSection.classList.toggle("blackout-active", game.status === "playing" && adminScreenHidden);
  }
  const hideBtn = $("btnHideAdminScreen");
  if (hideBtn) {
    hideBtn.hidden = !(game.status === "playing" && !adminScreenHidden);
    hideBtn.onclick = () => {
      adminScreenHidden = true;
      if (adminRerenderFn) adminRerenderFn();
    };
  }

  if (game.status === "playing" && adminScreenHidden) {
    el.innerHTML = `
      <div class="admin-blackout">
        <button class="big-btn" id="btnRevealAdminScreen">▶️ 이 버튼을 누르면 게임 진행 상황이 다시 보여요</button>
      </div>
    `;
    $("btnRevealAdminScreen").addEventListener("click", () => {
      adminScreenHidden = false;
      if (adminRerenderFn) adminRerenderFn();
    });
    return;
  }

  if (game.status === "lobby") {
    el.innerHTML = `
      <div class="title-row">
        <h1>관리자 대기실</h1>
        <p>참가자들에게 아래 코드를 알려주세요</p>
      </div>
      <div class="card">
        <div class="code-display">${game.code}</div>
        <p class="center-text sub-text">목표 인원: ${game.maxPlayers}명 · 현재 참가: ${players.length}명</p>
        <ul class="lobby-list" id="lobbyPlayerList"></ul>
        ${renderRoleSetup(game, players.length)}
        <button class="big-btn" id="btnStartGame" ${players.length < 3 ? "disabled" : ""}>
          ${players.length < 3 ? "최소 3명 필요" : "🎬 게임 시작하기"}
        </button>
      </div>
    `;
    const list = $("lobbyPlayerList");
    list.innerHTML = renderLobbyListItems(
      players,
      players.map((p) => p.id),
      null,
      true
    );
    wireLobbyEditButtons(list, code, players);
    wireRoleSetup(code, game, players.length);
    $("btnStartGame").addEventListener("click", () => {
      const btn = $("btnStartGame");
      btn.disabled = true;
      startGame(code, game.mafiaCountSetting).catch((err) => {
        console.error(err);
        alert("게임 시작 중 오류가 발생했습니다: " + err.message);
        btn.disabled = false;
      });
    });
    return;
  }

  if (game.status === "ended") {
    // 게임이 완전히 끝난 화면: 결과 안내와 버튼을 위쪽에 한 줄로 나란히 배치하고,
    // 그 아래 관리자 실시간 화면과 같은 7열 참가자 명단(역할/생존여부 포함)을 보여준다.
    el.innerHTML = `
      ${renderCodeChip(game.code)}
      <div class="ended-top-row">
        ${renderWinnerModalInline(game)}
        <div class="card center-text ended-btn-card">
          <button class="big-btn secondary" id="btnEndToHome">🏠 홈으로</button>
        </div>
        <div class="card center-text ended-btn-card">
          <button class="big-btn" id="btnEndToNewGame">🆕 새 게임 만들기</button>
        </div>
      </div>
      <hr class="thin-divider" />
      ${renderEndedGrid(players, true)}
    `;

    // 게임이 완전히 끝났으므로 홈으로 가든 새 게임을 만들든 이 방은 완전히 삭제한다.
    async function endAndDeleteRoom() {
      if (!confirm("이 게임방을 완전히 삭제합니다. 계속할까요? (되돌릴 수 없습니다)")) return false;
      // 삭제 후에도 리스너가 남아있으면 "게임을 찾을 수 없습니다" 알림이 중복으로 뜨므로 먼저 정리한다.
      if (adminUnsubGame) adminUnsubGame();
      if (adminUnsubPlayers) adminUnsubPlayers();
      if (adminTickInterval) clearInterval(adminTickInterval);
      try {
        await deleteGameCompletely(code);
      } catch (err) {
        console.error(err);
        alert("방 삭제 중 오류가 발생했습니다: " + err.message);
        return false;
      }
      clearSession();
      return true;
    }

    $("btnEndToHome").addEventListener("click", async () => {
      if (await endAndDeleteRoom()) showScreen("screen-home");
    });
    $("btnEndToNewGame").addEventListener("click", async () => {
      if (await endAndDeleteRoom()) enterCreateScreen();
    });
    return;
  }

  // playing
  // 카운트다운은 아래쪽 "진행 조작" 패널에 버튼과 함께 표시되므로, 여기서는 중복으로
  // 뜨지 않도록 includeCountdown: false로 렌더링한다.
  const liveRevealBox =
    game.phase === "day" && game.daySubphase === "reveal"
      ? renderDayRevealBox(game, players, false)
      : game.phase === "night" && game.nightSubphase === "reveal"
      ? renderNightRevealBox(game, players, false)
      : "";
  // 화면 전체 폭을 쓰는 세로 배치: 코드/밤 배너 → 밤 진행 상황 → 인원 현황 →
  // 선택 현황(+가짜투표 현황) → 결과 발표 박스 → 실시간 참가자 그리드(득표/색상
  // 표시 포함) → 진행 조작 버튼. 이름+역할은 참가자 그리드 카드에 이미 나오므로
  // 별도 목록으로 중복해서 보여주지 않는다.
  el.innerHTML = `
    ${renderCodeChip(game.code)}
    ${renderPhaseBanner(game)}
    ${renderNightStatusPanel(game, players)}
    ${renderCountsRow(game, players)}
    ${renderAdminTieBanner(game, players)}
    ${renderAdminStatusBox(game, players)}
    ${liveRevealBox}
    <hr class="thin-divider" />
    ${renderAdminLiveGrid(game, players)}
    ${renderAdminControlPanel(code, game, players)}
  `;
  wireAdminControlPanel(code, game, players);
}

// 관리자 대기실의 역할 구성 박스: 기본 마피아 수를 보여주고, 시작 전에 −/+ 로 바꿀 수 있다.
// 정한 값은 게임 문서(mafiaCountSetting)에 저장해서 다시 그려지거나 재접속해도 유지된다.
function renderRoleSetup(game, total) {
  if (total < 3) {
    return `<div class="role-setup sub-text">3명 이상 모이면 역할 구성이 표시됩니다.</div>`;
  }
  const c = computeRoleCounts(total, game.mafiaCountSetting);
  const def = resolveMafiaCount(total, null);
  const max = maxMafiaCount(total);
  const isCustom = Number.isInteger(game.mafiaCountSetting) && c.mafiaCount !== def;
  return `
    <div class="role-setup">
      <div class="role-setup-mafia">
        <span class="role-setup-label">🔪 마피아</span>
        <button type="button" class="role-step-btn" id="btnMafiaMinus" ${c.mafiaCount <= 1 ? "disabled" : ""}>−</button>
        <span class="role-setup-num">${c.mafiaCount}명</span>
        <button type="button" class="role-step-btn" id="btnMafiaPlus" ${c.mafiaCount >= max ? "disabled" : ""}>+</button>
        ${
          isCustom
            ? `<button type="button" class="role-reset-btn" id="btnMafiaReset">기본값(${def}명)으로</button>`
            : `<span class="sub-text">(기본값)</span>`
        }
      </div>
      <div class="sub-text">💉 의사 ${c.doctorCount}명 · 🔍 경찰 ${c.policeCount}명 · 🙂 시민 ${c.citizenCount}명</div>
    </div>
  `;
}

function wireRoleSetup(code, game, total) {
  if (total < 3) return;
  const current = computeRoleCounts(total, game.mafiaCountSetting).mafiaCount;
  const setMafia = (value) =>
    gameRef(code)
      .update({ mafiaCountSetting: value })
      .catch((err) => alert("마피아 수 변경 중 오류가 발생했습니다: " + err.message));
  const minus = $("btnMafiaMinus");
  const plus = $("btnMafiaPlus");
  const reset = $("btnMafiaReset");
  if (minus) minus.addEventListener("click", () => setMafia(Math.max(1, current - 1)));
  if (plus) plus.addEventListener("click", () => setMafia(Math.min(maxMafiaCount(total), current + 1)));
  if (reset) reset.addEventListener("click", () => setMafia(null));
}

async function startGame(code, mafiaSetting) {
  // 1) 새 참가를 먼저 잠근다. 2) 그 뒤에 참가자 명단을 서버에서 다시 읽는다.
  // 화면에 보이던 명단은 몇 백 ms 늦을 수 있어서, 그 틈에 들어온 사람이 역할 없이
  // 게임에 끼는 일이 없도록 잠근 뒤의 최신 명단으로 역할을 나눈다.
  await gameRef(code).update({ joinLocked: true });
  let players;
  try {
    const snap = await gameRef(code).collection("players").orderBy("joinedAt", "asc").get();
    players = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    await gameRef(code).update({ joinLocked: false });
    throw err;
  }
  if (players.length < 3) {
    await gameRef(code).update({ joinLocked: false });
    alert("최소 3명이 있어야 시작할 수 있습니다.");
    return;
  }
  const { mafiaCount, doctorCount, policeCount, citizenCount } = computeRoleCounts(players.length, mafiaSetting);
  const roles = [
    ...Array(mafiaCount).fill("mafia"),
    ...Array(doctorCount).fill("doctor"),
    ...Array(policeCount).fill("police"),
    ...Array(citizenCount).fill("citizen"),
  ];
  const shuffledRoles = shuffle(roles);

  const batch = db.batch();
  players.forEach((p, i) => {
    const ref = gameRef(code).collection("players").doc(p.id);
    batch.update(ref, { role: shuffledRoles[i], alive: true });
  });
  batch.update(gameRef(code), {
    // 역할을 받은 참가자 목록. 이 목록에 없는 사람은 게임 도중에 끼어든 것이므로
    // 관리자 화면이 자동으로 지우고, 그 학생 화면은 처음 화면으로 돌려보낸다.
    playerIds: players.map((p) => p.id),
    status: "playing",
    phase: "day",
    daySubphase: "vote",
    dayNumber: 1,
    votes: {},
    voteCandidates: players.map((p) => p.id),
    voteRound: 1,
    winner: null,
    policeCandidates: [],
    policeChecks: {},
  });
  try {
    await batch.commit();
  } catch (err) {
    await gameRef(code).update({ joinLocked: false }).catch(() => {});
    throw err;
  }
}

// 게임이 시작된 뒤에도 화면 상단에서 참가 코드를 계속 확인할 수 있도록 표시한다.
function renderCodeChip(code) {
  return `<div class="center-text"><span class="code-chip">🔑 코드 ${code}</span></div>`;
}

// 가짜 경찰 조사 결과에 쓸 문구. 실제 결과처럼 보이도록 전부 긍정적인 표현만 사용한다.
const DECOY_POLICE_RESULTS = [
  "정말 착한 사람입니다.",
  "친구를 잘 도와주는 사람입니다.",
  "믿음직스러운 사람입니다.",
  "웃음이 많은 사람입니다.",
  "성실하고 부지런한 사람입니다.",
  "다정하고 친절한 사람입니다.",
  "용감하고 씩씩한 사람입니다.",
  "똑똑하고 지혜로운 사람입니다.",
  "인기가 많은 사람입니다.",
  "긍정 에너지가 넘치는 사람입니다.",
  "배려심이 많은 사람입니다.",
  "리더십이 뛰어난 사람입니다.",
];
function randomDecoyPoliceResult() {
  return DECOY_POLICE_RESULTS[Math.floor(Math.random() * DECOY_POLICE_RESULTS.length)];
}

// 밤에 실제로 행동하는 역할(마피아/의사/경찰)이 아닌 사람에게도 똑같이 생긴 선택 화면을
// 보여준다. 선택 결과 자체는 게임 진행에 영향을 주지 않지만, 옆에서 봤을 때 누가 진짜로
// 밤 행동을 하는지 구분할 수 없도록 모두에게 선택을 요청한다(진행 조건은 아님).
// locked가 true면(의사/경찰 차례) 한 번 선택한 뒤에는 바꿀 수 없다는 안내를 보여준다.
function renderDecoyVote(players, myId, candidates, promptText, selectedId, locked) {
  return `
    <p class="center-text night-alert">🚨 <span class="night-alert-tag">[가짜투표]</span> ${promptText}</p>
    <p class="center-text sub-text">${
      locked
        ? "(선택해도 게임 결과에는 전혀 반영되지 않아요. 한 번 선택하면 바꿀 수 없으니 신중하게 골라주세요!)"
        : "(선택해도 게임 결과에는 전혀 반영되지 않아요. 그래도 꼭 한 명을 선택해주세요!)"
    }</p>
    <hr class="thin-divider" />
    ${renderPlayerGrid(players, {
      mode: "decoy-vote",
      myId,
      selectedId,
      candidates,
    })}
  `;
}

/* ------------------------------------------------------------
   낮/밤 공통 표시 요소
   ------------------------------------------------------------ */
function renderPhaseBanner(game) {
  if (game.phase === "day") {
    const labels = { vote: "투표 시간", revote: "재투표 시간", reveal: "결과 발표" };
    // 첫 번째 낮에는 아직 서로 이름을 모르므로 자기소개 안내를 덧붙인다.
    const discussionHint =
      game.dayNumber === 1
        ? "태블릿이 보이지 않게 덮어두고 한 장소에 모여 돌아가며 자기소개를 하고 이야기를 나눠보세요."
        : "태블릿이 보이지 않게 덮어두고 한 장소에 모여 이야기를 나눠보세요.";
    return `<div class="phase-banner">☀️ 낮 ${game.dayNumber}일차 - ${labels[game.daySubphase] || ""}
      <span class="day-num">마피아로 의심되는 사람을 찾아 이야기해보세요</span>
      <span class="day-num">${discussionHint}</span></div>`;
  }
  if (game.phase === "night") {
    const labels = {
      // 마피아가 재투표 중이라는 사실이 이 공용 배너를 통해 마피아가 아닌 사람에게도
      // 드러나면 안 되므로, mafia_vote와 mafia_revote는 항상 같은 문구를 쓴다.
      // (재투표 여부는 관리자 화면의 "진행 조작" 패널에서만 별도로 표시된다.)
      mafia_vote: "마피아가 대상을 고르는 중",
      mafia_revote: "마피아가 대상을 고르는 중",
      doctor_vote: "의사가 살릴 사람을 고르는 중",
      police_vote: "경찰이 조사하는 중",
      reveal: "결과 발표",
    };
    // 실제로 선택 중인 화면에서는 "눈을 감고 기다리세요"가 실상과 맞지 않으므로,
    // 진짜 역할이 무엇을 하고 나머지는 가짜투표에 참여하면 되는지 안내한다.
    const subLabels = {
      mafia_vote: "진짜 마피아는 제거할 시민을 선택하고, 나머지는 가짜투표에 참여해주세요.",
      mafia_revote: "진짜 마피아는 제거할 시민을 선택하고, 나머지는 가짜투표에 참여해주세요.",
      doctor_vote: "진짜 의사는 살릴 사람을 선택하고, 나머지는 가짜투표에 참여해주세요.",
      police_vote: "진짜 경찰은 조사할 사람을 선택하고, 나머지는 가짜투표에 참여해주세요.",
      reveal: "눈을 감고 조용히 기다려주세요",
    };
    return `<div class="phase-banner">🌙 밤 ${game.dayNumber}일차 - ${labels[game.nightSubphase] || ""}
      <span class="day-num">${subLabels[game.nightSubphase] || "눈을 감고 조용히 기다려주세요"}</span></div>`;
  }
  return "";
}

function renderCountsRow(game, players) {
  const total = players.length;
  const aliveMafia = countByRole(players, "mafia");
  const aliveCitizen = countByRole(players, "citizen");
  const aliveDoctor = countByRole(players, "doctor");
  const alivePolice = countByRole(players, "police");
  return `
    <div class="counts-row">
      <div class="count-pill"><span class="label">총인원</span><span class="num">${total}</span></div>
      <div class="count-pill"><span class="label">생존마피아</span><span class="num">${aliveMafia}</span></div>
      <div class="count-pill"><span class="label">생존시민</span><span class="num">${aliveCitizen}</span></div>
      <div class="count-pill"><span class="label">생존의사</span><span class="num">${aliveDoctor}</span></div>
      <div class="count-pill"><span class="label">생존경찰</span><span class="num">${alivePolice}</span></div>
    </div>
  `;
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

// 대기실 명단을 렌더링한다. editableIds에 포함된 참가자 옆에는 이름 수정(✏️) 버튼을 붙이고,
// canKick이 true면(관리자 대기실) 그 옆에 내보내기(🗑️) 버튼도 붙인다.
function renderLobbyListItems(players, editableIds, selfId, canKick = false) {
  if (players.length === 0) {
    return `<li class="sub-text lobby-empty">아직 참가자가 없습니다...</li>`;
  }
  return players
    .map((p) => {
      const canEdit = editableIds.includes(p.id);
      const editBtn = canEdit
        ? `<button type="button" class="edit-name-btn" data-player-id="${p.id}">✏️</button>`
        : "";
      const kickBtn = canKick
        ? `<button type="button" class="kick-player-btn" data-player-id="${p.id}" title="내보내기">🗑️</button>`
        : "";
      const selfTag = p.id === selfId ? " (나)" : "";
      return `<li>🙋 ${escapeHtml(p.name)}${selfTag}${editBtn}${kickBtn}</li>`;
    })
    .join("");
}

function wireLobbyEditButtons(container, code, players) {
  container.querySelectorAll(".edit-name-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const player = players.find((p) => p.id === btn.dataset.playerId);
      if (!player) return;
      renamePlayer(code, player.id, player.name);
    });
  });
  container.querySelectorAll(".kick-player-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const player = players.find((p) => p.id === btn.dataset.playerId);
      if (!player) return;
      showConfirmModal(`<strong>${escapeHtml(player.name)}</strong> 학생을 내보낼까요?`, () => kickPlayer(code, player.id));
    });
  });
}

// 대기실에서 참가자를 내보낸다. 참가자 문서가 지워지면 그 학생 화면은 이를 감지해
// 자동으로 처음 화면으로 돌아간다.
async function kickPlayer(code, playerId) {
  try {
    await gameRef(code).collection("players").doc(playerId).delete();
  } catch (err) {
    console.error(err);
    alert("내보내기 중 오류가 발생했습니다: " + err.message);
  }
}

async function renamePlayer(code, playerId, currentName) {
  const input = prompt("새 이름을 입력하세요.", currentName);
  if (input === null) return;
  const newName = input.trim();
  if (!newName) {
    alert("이름을 입력해주세요.");
    return;
  }
  if (newName === currentName) return;
  try {
    const existing = await gameRef(code).collection("players").where("name", "==", newName).get();
    if (!existing.empty) {
      alert("이미 사용 중인 이름입니다. 다른 이름을 입력해주세요.");
      return;
    }
    await gameRef(code).collection("players").doc(playerId).update({ name: newName });
  } catch (err) {
    console.error(err);
    alert("이름 변경 중 오류가 발생했습니다: " + err.message);
  }
}

// mode: 'day-vote' | 'night-mafia-vote' | 'night-doctor-vote' | 'night-police-vote' | 'decoy-vote' | 'plain'
function renderPlayerGrid(players, opts) {
  const { mode, myId, selectedId, candidates } = opts;
  const showRoleReveal = mode === "plain-with-reveal";

  return `<div class="grid">
    ${players
      .map((p) => {
        const isDead = !p.alive;
        const isCandidate = candidates ? candidates.includes(p.id) : true;
        const clickable =
          (mode === "day-vote" ||
            mode === "night-mafia-vote" ||
            mode === "night-doctor-vote" ||
            mode === "night-police-vote" ||
            mode === "decoy-vote") &&
          !isDead &&
          isCandidate &&
          p.id !== myId;
        const selected = selectedId === p.id;
        let revealTag = "";
        let cardClass = "player-card";
        if (isDead) cardClass += " dead";
        if (!clickable) cardClass += " not-selectable";
        if (selected) cardClass += " selected";

        if (isDead && p.role) {
          cardClass += ` revealed-${p.role}`;
          revealTag = `<span class="role-tag ${p.role}">${roleLabel(p.role)}</span>`;
        } else if (showRoleReveal && p.role) {
          revealTag = `<span class="role-tag ${p.role}">${roleLabel(p.role)}</span>`;
        }

        return `<div class="${cardClass}" data-player-id="${p.id}">
          <span class="avatar">${isDead ? "💀" : "🙂"}</span>
          <div class="pc-text">
            <div class="pname">${escapeHtml(p.name)}${p.id === myId ? " (나)" : ""}</div>
            ${revealTag}
          </div>
        </div>`;
      })
      .join("")}
  </div>`;
}

/* ------------------------------------------------------------
   관리자 진행 컨트롤 패널
   ------------------------------------------------------------ */
function tally(voteMap, candidates) {
  const counts = {};
  candidates.forEach((c) => (counts[c] = 0));
  Object.values(voteMap || {}).forEach((target) => {
    if (counts[target] !== undefined) counts[target]++;
  });
  return counts;
}

function topVoted(counts) {
  let max = 0;
  Object.values(counts).forEach((v) => { if (v > max) max = v; });
  if (max === 0) return [];
  return Object.keys(counts).filter((k) => counts[k] === max);
}

// 관리자 패널에 아직 투표/선택하지 않은 사람 명단을 ", 미투표자: A, B" 형태로 덧붙인다.
function renderNonVoterList(eligiblePlayers, responseMap, label) {
  const respondedIds = new Set(Object.keys(responseMap || {}));
  const remaining = eligiblePlayers.filter((p) => !respondedIds.has(p.id));
  if (remaining.length === 0) return "";
  return `, ${label}: ${remaining.map((p) => escapeHtml(p.name)).join(", ")}`;
}

// 모든 투표/선택 현황을 "이름표: X/Y명, 미참여자: A, B" 형태로 통일해서 보여준다.
function renderVoteStatusLine(label, eligiblePlayers, responseMap, nonVoterLabel) {
  const votedCount = Object.keys(responseMap || {}).length;
  return `<p class="sub-text">${label}: ${votedCount}/${eligiblePlayers.length}명${renderNonVoterList(
    eligiblePlayers,
    responseMap,
    nonVoterLabel
  )}</p>`;
}

// 밤에 실제 역할을 수행하지 않는 사람들의 "가짜 투표" 참여 현황을 관리자에게 보여준다.
// (참고용 현황일 뿐, 다음 단계 진행 조건에는 포함되지 않는다.)
function renderDecoyStatusLine(alivePlayers, excludeRole, decoyVotes) {
  const eligible = alivePlayers.filter((p) => p.role !== excludeRole);
  if (eligible.length === 0) return "";
  return renderVoteStatusLine("가짜 투표(다른 참가자) 참여 현황", eligible, decoyVotes, "미참여자");
}

// 현재 가장 많이 선택된 사람(동률이면 여러 명)의 이름만 간단히 보여준다.
// 득표 수나 후보 목록은 보여주지 않고, 최종(또는 현재 우세한) 이름만 표시한다.
function renderChosenName(voteMap, players) {
  const counts = {};
  Object.values(voteMap || {}).forEach((targetId) => {
    if (!targetId) return;
    counts[targetId] = (counts[targetId] || 0) + 1;
  });
  const winners = topVoted(counts);
  if (winners.length === 0) return "-";
  return winners.map((id) => escapeHtml(players.find((p) => p.id === id)?.name || "?")).join(", ");
}

// 경찰별 조사 결과를 "OOO(마피아)", "OOO(조사 실패)"처럼 짧게 보여준다.
// 경찰이 여러 명이면 각자 다른 사람을 조사할 수 있으므로 조사자별로 하나씩 보여준다.
function renderPoliceCheckSummary(policeChecks, players) {
  const entries = Object.entries(policeChecks || {});
  if (entries.length === 0) return "-";
  return entries
    .map(([, check]) => {
      const targetName = escapeHtml(players.find((p) => p.id === check.targetId)?.name || "?");
      const resultText = check.success ? (check.isMafia ? "마피아" : "마피아 아님") : "조사 실패";
      return `${targetName}(${resultText})`;
    })
    .join(", ");
}

// 밤 동안 계속 떠 있는 진행 상황 패널. 마피아/의사/경찰이 각자 누구를 선택했는지
// 실시간으로 보여주고, 낮이 되면(game.phase !== "night") 사라진다. 코드/밤 배너처럼
// 좌우 전체 폭을 쓰고, 세 항목을 나란히 배치한다.
function renderNightStatusPanel(game, players) {
  if (game.phase !== "night") return "";

  return `
    <div class="panel night-status-panel">
      <h3 style="margin-top:0;color:#7a54d4;">🌙 밤 진행 상황 (실시간)</h3>
      <div class="night-status-grid">
        <div class="night-status-item">
          <span class="night-status-label">🔪 마피아 선택:</span>
          <span class="night-status-value">${renderChosenName(game.nightVotes, players)}</span>
        </div>
        <div class="night-status-item">
          <span class="night-status-label">💉 의사 선택:</span>
          <span class="night-status-value">${renderChosenName(game.doctorVotes, players)}</span>
        </div>
        <div class="night-status-item">
          <span class="night-status-label">🔍 경찰 선택:</span>
          <span class="night-status-value">${renderPoliceCheckSummary(game.policeChecks, players)}</span>
        </div>
      </div>
    </div>
  `;
}

// 관리자 실시간 화면: 낮/밤 각 단계의 "선택 현황"과 "가짜 투표 현황"을 하나의
// 좌우로 긴 박스에 모아 보여준다. 투표할 것이 없는 대기 화면에서는 빈 문자열을 반환한다.
function renderAdminStatusBox(game, players) {
  const alivePlayers = aliveList(players);
  const lines = [];

  if (game.phase === "day" && (game.daySubphase === "vote" || game.daySubphase === "revote")) {
    const dayTieCount = (game.voteRound || 1) - 1;
    const dayLabel = dayTieCount > 0 ? `투표 현황(${dayTieCount}차 재투표)` : "투표 현황";
    lines.push(renderVoteStatusLine(dayLabel, alivePlayers, game.votes, "미투표자"));
  } else if (game.phase === "night") {
    const aliveMafia = alivePlayers.filter((p) => p.role === "mafia");
    const aliveDoctors = alivePlayers.filter((p) => p.role === "doctor");
    const alivePolice = alivePlayers.filter((p) => p.role === "police");

    if (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") {
      const mafiaTieCount = (game.nightRound || 1) - 1;
      const mafiaLabel = mafiaTieCount > 0 ? `마피아 투표 현황(${mafiaTieCount}차 재투표)` : "마피아 투표 현황";
      lines.push(renderVoteStatusLine(mafiaLabel, aliveMafia, game.nightVotes, "미투표자"));
      lines.push(renderDecoyStatusLine(alivePlayers, "mafia", game.decoyVotes));
    } else if (game.nightSubphase === "doctor_vote") {
      lines.push(renderVoteStatusLine("의사 선택 현황", aliveDoctors, game.doctorVotes, "미선택자"));
      lines.push(renderDecoyStatusLine(alivePlayers, "doctor", game.decoyVotes));
    } else if (game.nightSubphase === "police_vote") {
      lines.push(renderVoteStatusLine("경찰 조사 현황", alivePolice, game.policeChecks, "미선택자"));
      lines.push(renderDecoyStatusLine(alivePlayers, "police", game.decoyVotes));
    }
  }

  const content = lines.filter(Boolean).join("");
  if (!content) return "";
  return `<div class="panel vote-status-box">${content}</div>`;
}

// 지금 동률 재투표 중이면 { candidates, tieCount, label }을, 아니면 null을 돌려준다.
// 낮 투표와 밤 마피아 투표 모두 재투표 대상(동률 후보)만 candidates에 남는다.
function currentRevoteInfo(game) {
  if (game.phase === "day" && game.daySubphase === "revote" && (game.voteRound || 1) >= 2) {
    return { candidates: game.voteCandidates || [], tieCount: (game.voteRound || 1) - 1, label: "" };
  }
  if (game.phase === "night" && game.nightSubphase === "mafia_revote" && (game.nightRound || 1) >= 2) {
    return { candidates: game.nightCandidates || [], tieCount: (game.nightRound || 1) - 1, label: "마피아 " };
  }
  return null;
}

// 관리자 화면에도 참가자 화면과 같은 동률 안내 배너로 재투표 대상자를 알려준다.
function renderAdminTieBanner(game, players) {
  const info = currentRevoteInfo(game);
  if (!info) return "";
  const names = players
    .filter((p) => info.candidates.includes(p.id))
    .map((p) => escapeHtml(p.name))
    .join(", ");
  return `<div class="tie-banner">🤝 ${info.label}${info.tieCount}차 동률 발생! 재투표 대상: <strong>${names}</strong></div>`;
}

// 참가자 아이콘: 관리자 화면에서는 항상 역할을 알 수 있으므로, 역할별로 다르지만
// 비슷한 느낌의 아이콘을 보여준다.
function adminRoleIcon(role) {
  if (role === "mafia") return "🥷";
  if (role === "doctor") return "🧑‍⚕️";
  if (role === "police") return "👮";
  return "🙂";
}

// 지금 단계에서 "몇 표 받았는지" 계산할 때 쓸 투표 데이터/후보 목록을 정해준다.
function currentVoteContext(game, players) {
  const alive = aliveList(players);
  if (game.phase === "day") {
    return { voteMap: game.votes, candidates: game.voteCandidates || alive.map((p) => p.id) };
  }
  if (game.phase === "night") {
    if (game.nightSubphase === "doctor_vote") {
      return { voteMap: game.doctorVotes, candidates: alive.map((p) => p.id) };
    }
    if (game.nightSubphase === "police_vote") {
      const policeVoteMap = {};
      Object.entries(game.policeChecks || {}).forEach(([voterId, check]) => {
        policeVoteMap[voterId] = check.targetId;
      });
      return { voteMap: policeVoteMap, candidates: game.policeCandidates || alive.map((p) => p.id) };
    }
    // mafia_vote/mafia_revote/reveal: 마피아 투표 결과를 계속 보여준다.
    return { voteMap: game.nightVotes, candidates: game.nightCandidates || alive.map((p) => p.id) };
  }
  return { voteMap: {}, candidates: alive.map((p) => p.id) };
}

// 관리자 화면에서 낮/밤 내내 보여주는 실시간 참가자 그리드. 한 줄에 7개씩,
// 아이콘은 왼쪽/이름은 오른쪽에 두고, 하단에는 득표수(후보가 아니면 "생존")를 보여준다.
// 밤에는 마피아의 최다 득표 대상을 연한 빨강, 의사가 살리려는 대상을 연한 초록으로
// (초록이 우선) 카드 배경에 표시하고, 경찰이 조사한 대상은 역할 글씨를 진한 노랑으로
// 표시한다. 이 색 표시는 그 단계가 지나도 밤이 끝날 때까지 계속 남아있다.
// 관리자 화면 전용: 마피아 팀과 시민 팀(경찰 → 의사 → 시민 순)으로 나눈다.
// 참가자 화면은 역할이 드러나지 않도록 계속 참가 순서(섞인 상태)로 보여준다.
const ADMIN_ROLE_ORDER = { mafia: 0, police: 1, doctor: 2, citizen: 3 };
function splitTeamsForAdmin(players) {
  const order = (p) => ADMIN_ROLE_ORDER[p.role] ?? 4;
  const sorted = players
    .map((p, i) => ({ p, i }))
    .sort((a, b) => order(a.p) - order(b.p) || a.i - b.i)
    .map((x) => x.p);
  return {
    mafia: sorted.filter((p) => p.role === "mafia"),
    citizens: sorted.filter((p) => p.role !== "mafia"),
  };
}

function renderAdminTeamGrids(players, cardFn) {
  const { mafia, citizens } = splitTeamsForAdmin(players);
  return `
    <div class="admin-team-label mafia">🔪 마피아 팀 (${mafia.length}명)</div>
    <div class="admin-live-grid">${mafia.map(cardFn).join("")}</div>
    <div class="admin-team-label citizen">🙂 시민 팀 · 경찰·의사·시민 (${citizens.length}명)</div>
    <div class="admin-live-grid">${citizens.map(cardFn).join("")}</div>
  `;
}

function renderAdminLiveGrid(game, players) {
  const alive = aliveList(players);
  const { voteMap, candidates } = currentVoteContext(game, players);
  const revoteInfo = currentRevoteInfo(game);
  const revoteIds = new Set(revoteInfo ? revoteInfo.candidates : []);

  let redIds = new Set();
  let greenIds = new Set();
  let yellowDarkIds = new Set();
  let yellowLightIds = new Set();
  if (game.phase === "night") {
    redIds = new Set(topVoted(tally(game.nightVotes || {}, game.nightCandidates || alive.map((p) => p.id))));
    greenIds = new Set(topVoted(tally(game.doctorVotes || {}, alive.map((p) => p.id))));
    Object.values(game.policeChecks || {}).forEach((c) => {
      if (c.success) yellowDarkIds.add(c.targetId);
      else yellowLightIds.add(c.targetId);
    });
  } else if (game.phase === "day") {
    redIds = new Set(topVoted(tally(game.votes || {}, game.voteCandidates || alive.map((p) => p.id))));
  }

  const cardFn = (p) => {
      const isDead = !p.alive;
      let footer;
      if (isDead) {
        footer = "탈락";
      } else if (candidates && !candidates.includes(p.id)) {
        footer = "생존";
      } else {
        const n = Object.values(voteMap || {}).filter((t) => t === p.id).length;
        footer = revoteIds.has(p.id) ? `🤝 재투표 ${n}표` : `${n}표`;
      }

      let cardClass = "admin-vote-card";
      if (isDead) {
        cardClass += " dead";
      } else if (greenIds.has(p.id)) {
        cardClass += " vote-lead-green";
      } else if (redIds.has(p.id)) {
        cardClass += " vote-lead-red";
      } else if (yellowDarkIds.has(p.id)) {
        cardClass += " vote-lead-yellow-dark";
      } else if (yellowLightIds.has(p.id)) {
        cardClass += " vote-lead-yellow-light";
      }
      // 재투표 대상(동률 후보)은 배경색과 별개로 노란 테두리로 항상 눈에 띄게 한다.
      if (!isDead && revoteIds.has(p.id)) cardClass += " revote-target";

      const roleTagClass = `role-tag ${p.role}`;
      const icon = isDead ? "💀" : adminRoleIcon(p.role);

      return `
        <div class="${cardClass}">
          <span class="avatar">${icon}</span>
          <div class="avc-text">
            <div class="pname">${escapeHtml(p.name)}</div>
            <span class="${roleTagClass}">${roleLabel(p.role)}</span>
          </div>
          <div class="avc-footer">${footer}</div>
        </div>
      `;
  };

  return renderAdminTeamGrids(players, cardFn);
}

// 게임 완전 종료 화면에서 쓰는 참가자 명단: 실시간 득표 표시 없이, 역할과
// 생존/탈락 여부만 관리자 실시간 그리드와 같은 모양(7열, 아이콘 왼쪽)으로 보여준다.
// byTeam이 true면(관리자 종료 화면) 마피아 팀 / 시민 팀으로 나눠 보여준다.
function renderEndedGrid(players, byTeam = false) {
  const cardFn = (p) => {
      const isDead = !p.alive;
      const icon = isDead ? "💀" : adminRoleIcon(p.role);
      const cardClass = `admin-vote-card${isDead ? " dead" : ""}`;
      return `
        <div class="${cardClass}">
          <span class="avatar">${icon}</span>
          <div class="avc-text">
            <div class="pname">${escapeHtml(p.name)}</div>
            <span class="role-tag ${p.role}">${roleLabel(p.role)}</span>
          </div>
          <div class="avc-footer">${isDead ? "탈락" : "생존"}</div>
        </div>
      `;
  };

  if (byTeam) return renderAdminTeamGrids(players, cardFn);
  return `<div class="admin-live-grid">${players.map(cardFn).join("")}</div>`;
}

function renderAdminControlPanel(code, game, players) {
  const alivePlayers = aliveList(players);

  if (game.phase === "day") {
    // 투표 중에는 위쪽에 인원 현황/투표 현황 박스와 참가자 그리드가 이미 실시간으로
    // 보여주므로, 여기서는 수동 마감 버튼 하나만 가운데에 둔다(점선 박스 없이).
    if (game.daySubphase === "vote" || game.daySubphase === "revote") {
      return `<div class="center-text admin-action-row">
        <button class="big-btn" id="btnCloseVote">✅ 지금 바로 투표 마감하고 결과 확인</button>
      </div>`;
    }
    if (game.daySubphase === "reveal") {
      return `<div class="admin-panel">
        ${renderCountdownText(game.revealDeadline, "🌙 밤이 됩니다")}
        <button class="big-btn" id="btnGoNight">🌙 지금 바로 밤으로 진행하기</button>
      </div>`;
    }
  }

  if (game.phase === "night") {
    const alivePolice = alivePlayers.filter((p) => p.role === "police");

    if (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") {
      return `<div class="center-text admin-action-row">
        <button class="big-btn" id="btnCloseMafiaVote">✅ 지금 바로 마피아 투표 마감하고 결과 확인</button>
      </div>`;
    }
    if (game.nightSubphase === "doctor_vote") {
      return `<div class="center-text admin-action-row">
        <button class="big-btn" id="btnCloseDoctorVote">✅ 지금 바로 의사 선택 마감하고 결과 확인</button>
      </div>`;
    }
    if (game.nightSubphase === "police_vote") {
      const votedCount = Object.keys(game.policeChecks || {}).length;
      const allDone = alivePolice.length > 0 && votedCount >= alivePolice.length;
      return `<div class="center-text admin-action-row">
        ${allDone ? renderCountdownText(game.revealDeadline, "☀️ 결과 확인으로 넘어갑니다") : ""}
        <button class="big-btn" id="btnClosePoliceVote">✅ 지금 바로 ${allDone ? "결과 확인" : "경찰 조사 마감하고 결과 확인"}</button>
      </div>`;
    }
    if (game.nightSubphase === "reveal") {
      return `<div class="admin-panel">
        ${renderCountdownText(game.revealDeadline, "☀️ 낮이 됩니다")}
        <button class="big-btn" id="btnGoDay">☀️ 지금 바로 낮으로 진행하기</button>
      </div>`;
    }
  }

  return "";
}

function wireAdminControlPanel(code, game, players) {
  const btnCloseVote = $("btnCloseVote");
  if (btnCloseVote) {
    btnCloseVote.addEventListener("click", () => runAdminAction(() => closeDayVote(code, game, players)));
  }

  const btnGoNight = $("btnGoNight");
  if (btnGoNight) {
    btnGoNight.addEventListener("click", () => runAdminAction(() => goToNight(code, players)));
  }

  const btnCloseMafiaVote = $("btnCloseMafiaVote");
  if (btnCloseMafiaVote) {
    btnCloseMafiaVote.addEventListener("click", () => runAdminAction(() => closeMafiaVote(code, game, players)));
  }

  const btnCloseDoctorVote = $("btnCloseDoctorVote");
  if (btnCloseDoctorVote) {
    btnCloseDoctorVote.addEventListener("click", () => runAdminAction(() => closeDoctorVote(code, game, players)));
  }

  const btnClosePoliceVote = $("btnClosePoliceVote");
  if (btnClosePoliceVote) {
    btnClosePoliceVote.addEventListener("click", () => runAdminAction(() => closePolicePhase(code, game, players)));
  }

  const btnGoDay = $("btnGoDay");
  if (btnGoDay) {
    btnGoDay.addEventListener("click", () => runAdminAction(() => goToDay(code, game, players)));
  }
}

async function goToNight(code, players) {
  const aliveNonMafia = aliveList(players).filter((p) => p.role !== "mafia");
  await gameRef(code).update({
    phase: "night",
    nightSubphase: "mafia_vote",
    nightVotes: {},
    nightCandidates: aliveNonMafia.map((p) => p.id),
    nightRound: 1,
    mafiaTargetId: null,
    doctorVotes: {},
    policeCandidates: [],
    policeChecks: {},
    decoyVotes: {},
    lastNightResult: null,
    revealDeadline: null,
  });
}

async function goToDoctorPhase(code, players) {
  const aliveDoctors = aliveList(players).filter((p) => p.role === "doctor");
  if (aliveDoctors.length > 0) {
    await gameRef(code).update({
      nightSubphase: "doctor_vote",
      doctorVotes: {},
      decoyVotes: {},
      revealDeadline: null,
    });
  } else {
    // 의사가 없으면 곧장 경찰 조사로 넘어간다 (여기 도달했다면 경찰이 살아있다는 뜻).
    await goToPolicePhase(code, players);
  }
}

async function goToPolicePhase(code, players) {
  const aliveTargets = aliveList(players).map((p) => p.id);
  await gameRef(code).update({
    nightSubphase: "police_vote",
    policeCandidates: aliveTargets,
    policeChecks: {},
    decoyVotes: {},
    revealDeadline: null,
  });
}

async function goToDay(code, game, players) {
  const alive = aliveList(players);
  await gameRef(code).update({
    phase: "day",
    daySubphase: "vote",
    dayNumber: (game.dayNumber || 1) + 1,
    votes: {},
    voteCandidates: alive.map((p) => p.id),
    voteRound: 1,
    lastDayResult: null,
    revealDeadline: null,
  });
}

async function closeDayVote(code, game, players) {
  const counts = tally(game.votes, game.voteCandidates);
  const winners = topVoted(counts);

  if (winners.length === 0) {
    // 아무도 투표하지 않음 -> 탈락자 없음
    await applyDayResult(code, { eliminatedId: null, noVotes: true });
    return;
  }

  if (winners.length > 1) {
    // 동률인 사람들만 데리고 최다 득표자가 1명이 될 때까지 계속 재투표한다.
    await gameRef(code).update({
      daySubphase: "revote",
      voteCandidates: winners,
      votes: {},
      voteRound: (game.voteRound || 1) + 1,
    });
    return;
  }

  await applyDayResult(code, { eliminatedId: winners[0] });
}

async function applyDayResult(code, { eliminatedId, noVotes }) {
  const playersSnap = await gameRef(code).collection("players").get();
  const players = playersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  let eliminatedName = null;
  let eliminatedRole = null;

  if (eliminatedId) {
    await gameRef(code).collection("players").doc(eliminatedId).update({ alive: false });
    const p = players.find((pp) => pp.id === eliminatedId);
    eliminatedName = p?.name || "";
    eliminatedRole = p?.role || "";
  }

  const updatedPlayers = players.map((p) => (p.id === eliminatedId ? { ...p, alive: false } : p));
  const winner = checkWinner(updatedPlayers);

  await gameRef(code).update({
    daySubphase: "reveal",
    lastDayResult: { eliminatedId: eliminatedId || null, eliminatedName, eliminatedRole, noVotes: !!noVotes },
    status: winner ? "ended" : "playing",
    phase: winner ? "ended" : "day",
    winner: winner || null,
    winnerTrigger: winner ? "day" : null,
    revealDeadline: winner ? null : Date.now() + REVEAL_COUNTDOWN_MS,
  });
}

async function closeMafiaVote(code, game, players) {
  const counts = tally(game.nightVotes, game.nightCandidates);
  const winners = topVoted(counts);

  if (winners.length === 0) {
    await resolveNight(code, { mafiaTargetId: null });
    return;
  }

  if (winners.length > 1) {
    // 동률인 대상들만 데리고 최다 득표자가 1명이 될 때까지 계속 재투표한다.
    // 가짜 투표는 마피아 차례 전체에서 한 번만 하면 되므로(재투표해도 다시 요구하지 않음)
    // decoyVotes는 여기서 초기화하지 않는다.
    await gameRef(code).update({
      nightSubphase: "mafia_revote",
      nightCandidates: winners,
      nightVotes: {},
      nightRound: (game.nightRound || 1) + 1,
    });
    return;
  }

  const targetId = winners[0];
  const aliveDoctors = aliveList(players).filter((p) => p.role === "doctor");
  const alivePolice = aliveList(players).filter((p) => p.role === "police");
  if (aliveDoctors.length === 0 && alivePolice.length === 0) {
    await resolveNight(code, { mafiaTargetId: targetId });
  } else {
    // 대기 없이 곧바로 의사(또는 경찰) 선택으로 넘어간다.
    await gameRef(code).update({ mafiaTargetId: targetId });
    await goToDoctorPhase(code, players);
  }
}

async function closeDoctorVote(code, game, players) {
  const alivePolice = aliveList(players).filter((p) => p.role === "police");
  if (alivePolice.length === 0) {
    await resolveNight(code, { mafiaTargetId: game.mafiaTargetId, doctorVotes: game.doctorVotes });
  } else {
    // 대기 없이 곧바로 경찰 조사로 넘어간다.
    await goToPolicePhase(code, players);
  }
}

async function closePolicePhase(code, game, players) {
  await resolveNight(code, { mafiaTargetId: game.mafiaTargetId, doctorVotes: game.doctorVotes });
}

async function resolveNight(code, { mafiaTargetId, doctorVotes }) {
  const playersSnap = await gameRef(code).collection("players").get();
  const players = playersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  let saved = false;
  let doctorFailed = false;
  let killedName = null;
  let killedRole = null;

  if (mafiaTargetId) {
    const targetPlayer = players.find((pp) => pp.id === mafiaTargetId);
    const savedSet = new Set(Object.values(doctorVotes || {}));
    const doctorTriedToSave = savedSet.has(mafiaTargetId);
    // 의사는 경찰을 살릴 수 없다: 경찰을 선택했더라도 실제로는 구해지지 않는다.
    const isPolice = targetPlayer && targetPlayer.role === "police";
    saved = doctorTriedToSave && !isPolice;
    doctorFailed = doctorTriedToSave && isPolice;
    if (!saved) {
      await gameRef(code).collection("players").doc(mafiaTargetId).update({ alive: false });
      killedName = targetPlayer?.name || "";
      killedRole = targetPlayer?.role || "";
    }
  }

  const updatedPlayers = players.map((p) => (p.id === mafiaTargetId && !saved ? { ...p, alive: false } : p));
  const winner = checkWinner(updatedPlayers);

  await gameRef(code).update({
    nightSubphase: "reveal",
    lastNightResult: {
      targetId: mafiaTargetId || null,
      targetName: killedName,
      targetRole: killedRole,
      saved,
      doctorFailed,
      nobody: !mafiaTargetId,
    },
    status: winner ? "ended" : "playing",
    phase: winner ? "ended" : "night",
    winner: winner || null,
    winnerTrigger: winner ? "night" : null,
    revealDeadline: winner ? null : Date.now() + REVEAL_COUNTDOWN_MS,
  });
}

function checkWinner(players) {
  const aliveMafia = players.filter((p) => p.alive && p.role === "mafia").length;
  const aliveOthers = players.filter((p) => p.alive && p.role !== "mafia").length;
  if (aliveMafia === 0) return "citizen";
  if (aliveOthers <= aliveMafia) return "mafia";
  return null;
}

function renderWinnerModalInline(game) {
  if (!game.winner) return "";
  const isCitizen = game.winner === "citizen";
  return `
    <div class="card">
      <div class="result-icon-row">
        <span class="icon">${isCitizen ? "🎉" : "🔪"}</span>
        <div class="result-icon-text">
          <h2 class="${isCitizen ? "winner-citizen" : "winner-mafia"}">${isCitizen ? "시민 승리!" : "마피아 승리!"}</h2>
          <p class="sub-text">${isCitizen ? "마피아를 모두 찾아냈습니다." : "마피아의 수가 시민 수 이상이 되었습니다."}</p>
        </div>
      </div>
    </div>
  `;
}

/* ============================================================
   플레이어 세션
   ============================================================ */
let playerUnsubGame = null;
let playerUnsubPlayers = null;
let playerTickInterval = null;
let playerRerenderFn = null;
// 내 역할 정보를 옆에서 볼 수 없게 가려두는 기능. 누를 때만 켜지고, 낮/밤이
// 바뀌어 화면이 다시 그려져도(onSnapshot) 꺼질 때까지 계속 가려진 상태를 유지한다.
let playerInfoHidden = false;

function startPlayerSession(code, playerId) {
  showScreen("screen-player");
  playerInfoHidden = false;
  if (playerUnsubGame) playerUnsubGame();
  if (playerUnsubPlayers) playerUnsubPlayers();
  if (playerTickInterval) clearInterval(playerTickInterval);

  let latestGame = null;
  let latestPlayers = [];
  // 참가자 명단을 한 번이라도 받아온 뒤에만 "내가 명단에 없음 = 내보내짐"으로 판단한다.
  let playersLoaded = false;
  let wasInPlayers = false;

  const rerender = () => {
    if (!latestGame) return;
    const me = latestPlayers.find((p) => p.id === playerId);
    if (me && strayPlayers(latestGame, [me]).length > 0) {
      // 게임 시작 뒤에 새 이름으로 들어온 경우: 참가자 기록을 지우고 처음 화면으로 돌려보낸다.
      if (playerUnsubGame) playerUnsubGame();
      if (playerUnsubPlayers) playerUnsubPlayers();
      if (playerTickInterval) clearInterval(playerTickInterval);
      gameRef(code).collection("players").doc(playerId).delete().catch(() => {});
      clearSession();
      showScreen("screen-home");
      alert(NOT_JOINABLE_MSG);
      return;
    }
    if (me) wasInPlayers = true;
    if (!me && playersLoaded) {
      // 관리자가 대기실에서 내보냈거나(접속 중이 아닐 때 내보내진 경우 포함) 내 정보가 없음
      if (playerUnsubGame) playerUnsubGame();
      if (playerUnsubPlayers) playerUnsubPlayers();
      if (playerTickInterval) clearInterval(playerTickInterval);
      clearSession();
      showScreen("screen-home");
      alert(wasInPlayers ? "관리자가 대기실에서 내보냈습니다. 처음 화면으로 돌아갑니다." : "게임 정보를 찾을 수 없습니다. 처음 화면으로 돌아갑니다.");
      return;
    }
    if (!me) {
      renderPlayerWaiting("게임 정보를 불러오는 중입니다...");
      return;
    }
    const strayIds = new Set(strayPlayers(latestGame, latestPlayers).map((p) => p.id));
    renderPlayer(code, playerId, latestGame, latestPlayers.filter((p) => !strayIds.has(p.id)), me);
  };
  playerRerenderFn = rerender;

  // 결과 발표(reveal) 화면의 카운트다운 숫자가 매초 줄어들도록 주기적으로 다시 그린다.
  playerTickInterval = setInterval(() => {
    if (!latestGame) return;
    const inCountdown =
      (latestGame.daySubphase === "reveal" ||
        latestGame.nightSubphase === "reveal" ||
        latestGame.nightSubphase === "police_vote") &&
      latestGame.revealDeadline;
    if (inCountdown) rerender();
  }, 1000);

  playerUnsubGame = db.collection("games").doc(code).onSnapshot((snap) => {
    if (!snap.exists) {
      alert("게임이 삭제되었거나 찾을 수 없습니다.");
      clearSession();
      showScreen("screen-home");
      return;
    }
    const data = snap.data();
    if (data.status === "terminated") {
      alert("관리자가 게임을 종료했습니다. 처음 화면으로 돌아갑니다.");
      if (playerUnsubGame) playerUnsubGame();
      if (playerUnsubPlayers) playerUnsubPlayers();
      if (playerTickInterval) clearInterval(playerTickInterval);
      clearSession();
      showScreen("screen-home");
      return;
    }
    latestGame = data;
    setTheme(latestGame.phase);
    rerender();
  });

  playerUnsubPlayers = db
    .collection("games")
    .doc(code)
    .collection("players")
    .orderBy("joinedAt", "asc")
    .onSnapshot((snap) => {
      latestPlayers = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      playersLoaded = true;
      rerender();
    });
}

function renderPlayerWaiting(msg) {
  $("playerContent").innerHTML = waitingBox("⏳", `<p>${msg}</p>`);
}

function renderPlayer(code, playerId, game, players, me) {
  const el = $("playerContent");
  document.body.classList.toggle("player-dead", !me.alive);
  const badge = $("playerModeBadge");
  if (badge) badge.textContent = `🙋 참가자모드[${me.name}]`;

  const hideInfoBtn = $("btnHidePlayerInfo");
  if (hideInfoBtn) {
    hideInfoBtn.hidden = game.status !== "playing";
    hideInfoBtn.textContent = playerInfoHidden ? "👁️ 내 정보 보이기" : "🙈 내 정보 가리기";
    hideInfoBtn.onclick = () => {
      playerInfoHidden = !playerInfoHidden;
      if (playerRerenderFn) playerRerenderFn();
    };
  }

  if (game.status === "lobby") {
    el.innerHTML = `
      <div class="title-row">
        <h1>대기실</h1>
        <p>관리자가 게임을 시작할 때까지 기다려주세요</p>
      </div>
      <div class="card">
        <p class="center-text">참가 코드: <strong>${game.code}</strong></p>
        <p class="center-text sub-text">${players.length}명 참가 중</p>
        <ul class="lobby-list" id="playerLobbyList"></ul>
      </div>
    `;
    const list = $("playerLobbyList");
    list.innerHTML = renderLobbyListItems(players, [playerId], playerId);
    wireLobbyEditButtons(list, code, players);
    return;
  }

  if (game.status === "ended") {
    const isCitizen = game.winner === "citizen";
    // 관리자 종료 화면과 완전히 같은 레이아웃: 결과 발표 박스 + 버튼 박스를
    // 위쪽에 한 줄로 나란히 배치하고, 그 아래 7열 참가자 명단을 보여준다.
    el.innerHTML = `
      ${renderCodeChip(game.code)}
      <div class="ended-top-row">
        <div class="card center-text">
          <div class="result-icon-row">
            <span class="icon">${isCitizen ? "🎉" : "🔪"}</span>
            <div class="result-icon-text">
              <h2 class="${isCitizen ? "winner-citizen" : "winner-mafia"}">${isCitizen ? "시민 승리!" : "마피아 승리!"}</h2>
              <p class="sub-text">당신의 역할은 <strong>${roleLabel(me.role)}</strong> 였습니다.</p>
            </div>
          </div>
        </div>
        <div class="card center-text ended-btn-card">
          <button class="big-btn secondary" id="btnPlayerEndToHome">🏠 홈으로</button>
        </div>
        <div class="card center-text ended-btn-card">
          <button class="big-btn" id="btnJoinNewGame">🙋 새 게임 참여하기</button>
        </div>
      </div>
      <hr class="thin-divider" />
      ${renderEndedGrid(players)}
    `;
    $("btnPlayerEndToHome").addEventListener("click", () => {
      if (playerUnsubGame) playerUnsubGame();
      if (playerUnsubPlayers) playerUnsubPlayers();
      if (playerTickInterval) clearInterval(playerTickInterval);
      clearSession();
      showScreen("screen-home");
    });
    $("btnJoinNewGame").addEventListener("click", () => {
      if (playerUnsubGame) playerUnsubGame();
      if (playerUnsubPlayers) playerUnsubPlayers();
      if (playerTickInterval) clearInterval(playerTickInterval);
      clearSession();
      enterJoinScreen();
    });
    return;
  }

  // playing
  // "내 정보 가리기"가 켜져 있으면, 역할을 알 수 있는 박스(역할 박스 + 동료
  // 마피아 명단)를 통째로 중립적인 안내 박스 하나로 바꿔치기한다. 낮/밤이
  // 바뀌어 다시 그려져도 playerInfoHidden 값이 꺼지기 전까지는 계속 가려진다.
  let roleInfoArea;
  if (playerInfoHidden) {
    roleInfoArea = waitingBox(
      "🙈",
      `<p>내 정보가 가려져 있어요.</p><p class="sub-text">위쪽 "👁️ 내 정보 보이기" 버튼을 누르면 다시 볼 수 있어요.</p>`
    );
  } else {
    const myRoleBox = `
      <div class="role-box role-${me.role}">
        <span class="icon">${roleEmoji(me.role)}</span>
        <div class="role-box-text">
          <span class="role-name">당신은 ${roleLabel(me.role)}입니다.</span>
          <span class="role-desc">${roleDescription(me.role)}</span>
        </div>
      </div>
    `;

    let mafiaTeamBox = "";
    if (me.role === "mafia") {
      const teammates = players.filter((p) => p.role === "mafia" && p.id !== playerId);
      mafiaTeamBox = `
        <div class="mafia-team-box">
          🔪 동료 마피아: ${teammates.length ? teammates.map((p) => escapeHtml(p.name)).join(", ") : "없음 (당신 혼자입니다)"}
        </div>
      `;
    }
    roleInfoArea = `${myRoleBox}${mafiaTeamBox}`;
  }

  let actionArea = renderPlayerAction(code, playerId, game, players, me);
  const voteWarning = renderVoteWarning(game, players, me, playerId);
  if (voteWarning) {
    // 안내 문구 아래, 참가자 카드(버튼) 그리드 바로 위 가운데에 끼워 넣어 버튼과 겹치지 않게 한다.
    const divider = '<hr class="thin-divider" />';
    actionArea = actionArea.includes(divider)
      ? actionArea.replace(divider, `${voteWarning}${divider}`)
      : `${voteWarning}${actionArea}`;
  }

  el.innerHTML = `
    ${renderCodeChip(game.code)}
    ${renderPhaseBanner(game)}
    ${renderCountsRow(game, players)}
    ${roleInfoArea}
    ${actionArea}
  `;

  wirePlayerAction(code, playerId, game, players, me);
}

// 투표/선택 화면이 열린 뒤 7초가 지나도록 선택하지 않으면 빨간 경고 문구를 띄운다.
// 투표 단계(낮/밤, 재투표 차수 포함)가 바뀔 때마다 이 기기에서 처음 본 시각부터 잰다.
const VOTE_WARNING_DELAY_MS = 7000;
let voteWarningKey = null;
let voteWarningStartedAt = 0;
let voteWarningTimer = null;

// 지금 이 참가자가 해야 할 투표/선택이 남아 있으면 { key, isRevote }를, 아니면 null을 돌려준다.
function pendingVoteInfo(game, me, playerId) {
  if (game.status !== "playing" || !me.alive) return null;
  const decoyDone = !!(game.decoyVotes && game.decoyVotes[playerId]);
  if (game.phase === "day" && (game.daySubphase === "vote" || game.daySubphase === "revote")) {
    if (game.votes && game.votes[playerId]) return null;
    const round = game.voteRound || 1;
    return { key: `${game.code}-day-${game.dayNumber || 1}-${round}`, isRevote: round >= 2 };
  }
  if (game.phase === "night") {
    const night = game.dayNumber || 1;
    if (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") {
      const round = game.nightRound || 1;
      if (me.role === "mafia") {
        if (game.nightVotes && game.nightVotes[playerId]) return null;
        return { key: `${game.code}-mafia-${night}-${round}`, isRevote: round >= 2 };
      }
      // 가짜 투표는 마피아 차례 전체에서 한 번만 하면 되므로 재투표 차수와 상관없이 잰다.
      return decoyDone ? null : { key: `${game.code}-mafia-${night}`, isRevote: false };
    }
    if (game.nightSubphase === "doctor_vote") {
      const done = me.role === "doctor" ? !!(game.doctorVotes && game.doctorVotes[playerId]) : decoyDone;
      return done ? null : { key: `${game.code}-doctor-${night}`, isRevote: false };
    }
    if (game.nightSubphase === "police_vote") {
      const done = me.role === "police" ? !!(game.policeChecks && game.policeChecks[playerId]) : decoyDone;
      return done ? null : { key: `${game.code}-police-${night}`, isRevote: false };
    }
  }
  return null;
}

function renderVoteWarning(game, players, me, playerId) {
  const info = pendingVoteInfo(game, me, playerId);
  if (!info) {
    voteWarningKey = null;
    if (voteWarningTimer) clearTimeout(voteWarningTimer);
    voteWarningTimer = null;
    return "";
  }
  if (info.key !== voteWarningKey) {
    voteWarningKey = info.key;
    voteWarningStartedAt = Date.now();
    if (voteWarningTimer) clearTimeout(voteWarningTimer);
    // 7초가 되는 순간 다시 그려서 경고 문구가 나타나게 한다.
    voteWarningTimer = setTimeout(() => {
      voteWarningTimer = null;
      if (playerRerenderFn) playerRerenderFn();
    }, VOTE_WARNING_DELAY_MS + 50);
  }
  if (Date.now() - voteWarningStartedAt < VOTE_WARNING_DELAY_MS) return "";
  return `<div class="vote-warning">⚠️ ${info.isRevote ? "재투표 해주세요!" : "투표해주세요!"}</div>`;
}

function roleDescription(role) {
  if (role === "mafia") return "밤마다 동료와 함께 시민 한 명을 지목해 제거하세요.";
  if (role === "doctor") return "밤마다 한 사람을 선택해 마피아의 공격으로부터 지켜주세요.";
  if (role === "police") return "밤마다 한 사람을 조사해서 정체를 알아내세요.";
  return "낮 동안 대화를 통해 마피아를 찾아내 투표로 지목하세요.";
}

function renderPlayerAction(code, playerId, game, players, me) {
  if (!me.alive) {
    return `${waitingBox("👻", `<p>탈락했습니다. 게임이 끝날 때까지 지켜봐주세요.</p>`)}
      <hr class="thin-divider" />
      ${renderPlayerGrid(players, { mode: "plain", myId: playerId })}`;
  }

  if (game.phase === "day") {
    if (game.daySubphase === "vote" || game.daySubphase === "revote") {
      const myVote = game.votes ? game.votes[playerId] : null;
      const isTie = (game.voteRound || 1) >= 2;
      const candidates = game.voteCandidates || [];
      const votedCount = Object.keys(game.votes || {}).length;
      const eligibleCount = aliveList(players).length;
      const gridPlayers = isTie ? players.filter((p) => !p.alive || candidates.includes(p.id)) : players;
      const tieNames = players.filter((p) => candidates.includes(p.id)).map((p) => p.name).join(", ");
      const tieCount = (game.voteRound || 1) - 1;
      // 관리자 화면처럼 아직 투표하지 않은 사람 명단을 함께 보여준다.
      const nonVoterList = renderNonVoterList(aliveList(players), game.votes, "미투표자");
      return `
        ${
          isTie
            ? `<div class="tie-banner">🤝 ${tieCount}차 동률 발생! 득표수가 같아 <strong>${escapeHtml(tieNames)}</strong> 중 한 명에게 다시 투표해주세요.</div>
               <p class="center-text sub-text">[투표현황(${tieCount}차 재투표): ${votedCount} / ${eligibleCount}명]</p>
               ${nonVoterList ? `<p class="center-text sub-text non-voter-list">${nonVoterList.slice(2)}</p>` : ""}`
            : `<div class="vote-status-row sub-text">
                <span>마피아로 의심되는 사람이 있으면 투표해주세요. 모든 사람이 투표하면 결과가 나옵니다.</span>
                <span class="vote-status-tag">[투표현황: ${votedCount} / ${eligibleCount}명]</span>
              </div>
              ${nonVoterList ? `<p class="center-text sub-text non-voter-list">${nonVoterList.slice(2)}</p>` : ""}`
        }
        <hr class="thin-divider" />
        ${renderPlayerGrid(gridPlayers, {
          mode: "day-vote",
          myId: playerId,
          selectedId: myVote,
          candidates,
        })}
      `;
    }
    if (game.daySubphase === "reveal") {
      return renderDayRevealBox(game, players);
    }
  }

  if (game.phase === "night") {
    if (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") {
      if (me.role === "mafia") {
        const myVote = game.nightVotes ? game.nightVotes[playerId] : null;
        const isTie = (game.nightRound || 1) >= 2;
        const candidates = game.nightCandidates || [];
        const votedCount = Object.keys(game.nightVotes || {}).length;
        const eligibleCount = aliveList(players).filter((p) => p.role === "mafia").length;
        const gridPlayers = isTie ? players.filter((p) => !p.alive || candidates.includes(p.id)) : players;
        const tieNames = players.filter((p) => candidates.includes(p.id)).map((p) => p.name).join(", ");
        const tieCount = (game.nightRound || 1) - 1;
        return `
          ${
            isTie
              ? `<div class="tie-banner">🤝 ${tieCount}차 동률 발생! 득표수가 같아 <strong>${escapeHtml(tieNames)}</strong> 중 한 명에게 다시 투표해주세요.</div>
                 <p class="center-text sub-text">[투표현황(${tieCount}차 재투표): ${votedCount} / ${eligibleCount}명 (마피아)]</p>`
              : `<p class="center-text night-alert">🚨 <span class="night-alert-tag">[진짜투표]</span> 당신은 마피아입니다. 제거할 시민을 선택하세요.</p>
                 <p class="center-text sub-text">[투표현황: ${votedCount} / ${eligibleCount}명 (마피아)]</p>`
          }
          <hr class="thin-divider" />
          ${renderPlayerGrid(gridPlayers, {
            mode: "night-mafia-vote",
            myId: playerId,
            selectedId: myVote,
            candidates,
          })}
        `;
      }
      const myMafiaDecoy = game.decoyVotes ? game.decoyVotes[playerId] : null;
      return renderDecoyVote(
        players,
        playerId,
        players.filter((p) => p.alive).map((p) => p.id),
        "만약 당신이 마피아라면, 누구를 선택해서 죽이겠습니까?",
        myMafiaDecoy ? myMafiaDecoy.targetId : null,
        false
      );
    }
    if (game.nightSubphase === "doctor_vote") {
      if (me.role === "doctor") {
        const myVote = game.doctorVotes ? game.doctorVotes[playerId] : null;
        const candidates = players.filter((p) => p.alive).map((p) => p.id);
        const votedCount = Object.keys(game.doctorVotes || {}).length;
        const eligibleCount = aliveList(players).filter((p) => p.role === "doctor").length;
        return `
          <p class="center-text night-alert">🚨 <span class="night-alert-tag">[진짜투표]</span> 당신은 의사입니다. 누구를 살릴지 선택하세요.</p>
          <p class="center-text sub-text">[투표현황: ${votedCount} / ${eligibleCount}명 (의사)]</p>
          <hr class="thin-divider" />
          ${renderPlayerGrid(players, {
            mode: "night-doctor-vote",
            myId: playerId,
            selectedId: myVote,
            candidates,
          })}
        `;
      }
      const myDoctorDecoy = game.decoyVotes ? game.decoyVotes[playerId] : null;
      if (myDoctorDecoy) {
        return waitingBox("💉", `<p>선택을 완료했습니다. 다른 친구들을 기다려주세요...</p>`);
      }
      return renderDecoyVote(
        players,
        playerId,
        players.filter((p) => p.alive).map((p) => p.id),
        "만약 당신이 의사라면, 누구를 선택해서 살리겠습니까?",
        null,
        true
      );
    }
    if (game.nightSubphase === "police_vote") {
      if (me.role === "police") {
        const myCheck = game.policeChecks ? game.policeChecks[playerId] : null;
        if (myCheck) {
          const resultText = myCheck.success
            ? `<p><strong>${escapeHtml(myCheck.targetName)}</strong>님은
                <span class="badge ${myCheck.isMafia ? "mafia" : "citizen"}">${
                myCheck.isMafia ? "마피아" : "마피아 아님"
              }</span> 입니다.</p>`
            : `<p><strong>${escapeHtml(myCheck.targetName)}</strong>님에 대한 조사를 실패했습니다.</p>`;
          return `
            ${waitingBox(
              myCheck.success ? "🔍" : "❓",
              `${resultText}<p class="sub-text">잘 확인하세요. 다른 경찰이 조사를 마칠 때까지 기다려주세요.</p>`
            )}
            ${renderCountdownText(game.revealDeadline, "다음으로 넘어갑니다")}
          `;
        }
        const candidates = game.policeCandidates || [];
        const votedCount = Object.keys(game.policeChecks || {}).length;
        const eligibleCount = aliveList(players).filter((p) => p.role === "police").length;
        return `
          <p class="center-text night-alert">🚨 <span class="night-alert-tag">[진짜투표]</span> 당신은 경찰입니다. 조사할 사람을 선택하세요. 한 번 선택하면 바꿀 수 없어요.</p>
          <p class="center-text sub-text">[조사현황: ${votedCount} / ${eligibleCount}명 (경찰)]</p>
          <hr class="thin-divider" />
          ${renderPlayerGrid(players, {
            mode: "night-police-vote",
            myId: playerId,
            candidates,
          })}
        `;
      }
      const myPoliceDecoy = game.decoyVotes ? game.decoyVotes[playerId] : null;
      if (myPoliceDecoy) {
        const decoyTargetName = players.find((p) => p.id === myPoliceDecoy.targetId)?.name || "?";
        return `
          ${waitingBox(
            "🔍",
            `<p><strong>${escapeHtml(decoyTargetName)}</strong>님은 <strong>${escapeHtml(
              myPoliceDecoy.resultText
            )}</strong></p><p class="sub-text">다른 경찰이 조사를 마칠 때까지 기다려주세요.</p>`
          )}
          ${renderCountdownText(game.revealDeadline, "다음으로 넘어갑니다")}
        `;
      }
      return `
        ${renderDecoyVote(
          players,
          playerId,
          players.filter((p) => p.alive).map((p) => p.id),
          "만약 당신이 경찰이라면, 누구를 선택해서 조사하겠습니까?",
          null,
          true
        )}
        ${renderCountdownText(game.revealDeadline, "다음으로 넘어갑니다")}
      `;
    }
    if (game.nightSubphase === "reveal") {
      return renderNightRevealBox(game, players);
    }
  }

  return waitingBox("⏳", `<p>잠시만 기다려주세요...</p>`);
}

// 아이콘을 왼쪽, 문구를 오른쪽에 나란히 배치해 세로 높이를 줄인 공통 박스.
// (탈락/사망/대기 등 이 형태를 쓰는 모든 곳에 공통 적용한다.)
function waitingBox(icon, textHtml) {
  return `<div class="waiting-box"><span class="icon">${icon}</span><div class="waiting-box-text">${textHtml}</div></div>`;
}

// revealDeadline이 있으면(=게임이 아직 진행 중이면) "N초 뒤에 ~"라는 카운트다운 문구를 보여준다.
function renderCountdownText(deadline, label) {
  if (!deadline) return "";
  const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return `<div class="countdown-banner">⏳ <strong>${remaining}초</strong> 뒤에 ${label}</div>`;
}

// includeCountdown이 false면 카운트다운 문구를 붙이지 않는다. 관리자 화면에서는
// "진행 조작" 패널에 같은 카운트다운이 버튼과 함께 이미 표시되므로, 위쪽 결과 박스에서는
// 중복으로 뜨지 않도록 뺀다 (참가자 화면에는 진행 조작 패널이 없으므로 항상 표시한다).
function renderDayRevealBox(game, players, includeCountdown = true) {
  const r = game.lastDayResult;
  let icon, textHtml;
  if (!r || r.noVotes) {
    icon = "🤷";
    textHtml = `<p>아무도 투표하지 않아 탈락자가 없습니다.</p>`;
  } else {
    icon = r.eliminatedRole === "mafia" ? "🔪" : "😢";
    textHtml = `
      <p><strong>${escapeHtml(r.eliminatedName)}</strong>님이 탈락했습니다.</p>
      <p class="sub-text">정체는 <span class="badge ${r.eliminatedRole}">${roleLabel(r.eliminatedRole)}</span> 였습니다.</p>
    `;
  }
  return `${waitingBox(icon, textHtml)}${includeCountdown ? renderCountdownText(game.revealDeadline, "🌙 밤이 됩니다") : ""}`;
}

function renderNightRevealBox(game, players, includeCountdown = true) {
  const r = game.lastNightResult;
  let icon, textHtml;
  if (!r || r.nobody) {
    icon = "🌅";
    textHtml = `<p>어젯밤은 아무 일도 일어나지 않았습니다.</p>`;
  } else if (r.saved) {
    icon = "💉";
    textHtml = `<p>마피아의 공격이 있었지만 의사 선생님이 살렸습니다!</p>`;
  } else if (r.doctorFailed) {
    icon = "💀";
    textHtml = `
      <p>의사 선생님이 <strong>${escapeHtml(r.targetName)}</strong>님을 살리려 했지만 실패했습니다.</p>
      <p class="sub-text">정체는 <span class="badge ${r.targetRole}">${roleLabel(r.targetRole)}</span> 였습니다.</p>
    `;
  } else {
    icon = "💀";
    textHtml = `
      <p><strong>${escapeHtml(r.targetName)}</strong>님이 밤사이 목숨을 잃었습니다.</p>
      <p class="sub-text">정체는 <span class="badge ${r.targetRole}">${roleLabel(r.targetRole)}</span> 였습니다.</p>
    `;
  }
  return `${waitingBox(icon, textHtml)}${includeCountdown ? renderCountdownText(game.revealDeadline, "☀️ 낮이 됩니다") : ""}`;
}

function wirePlayerAction(code, playerId, game, players, me) {
  if (!me.alive) return;

  const grid = document.querySelector("#playerContent .grid");
  if (!grid) return;

  const mode =
    game.phase === "day" && (game.daySubphase === "vote" || game.daySubphase === "revote")
      ? "day"
      : game.phase === "night" && (game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") && me.role === "mafia"
      ? "night-mafia"
      : game.phase === "night" && game.nightSubphase === "doctor_vote" && me.role === "doctor"
      ? "night-doctor"
      : game.phase === "night" &&
        game.nightSubphase === "police_vote" &&
        me.role === "police" &&
        !(game.policeChecks && game.policeChecks[playerId])
      ? "night-police"
      : game.phase === "night" &&
        (((game.nightSubphase === "mafia_vote" || game.nightSubphase === "mafia_revote") && me.role !== "mafia") ||
          (game.nightSubphase === "doctor_vote" && me.role !== "doctor" && !(game.decoyVotes && game.decoyVotes[playerId])) ||
          (game.nightSubphase === "police_vote" && me.role !== "police" && !(game.decoyVotes && game.decoyVotes[playerId])))
      ? "decoy"
      : null;

  if (!mode) return;

  // 가짜 투표의 후보 목록은 실제 역할이 무엇이든 "죽은 사람만 빼고" 항상 동일하다.
  // (실제 투표 후보 목록을 그대로 쓰면, 진짜 후보에서 빠진 사람=진짜 역할 수행 대상이라는
  // 것이 드러나서 마피아 등의 정체가 노출될 수 있다.)
  const decoyCandidates = mode === "decoy" ? players.filter((p) => p.alive).map((p) => p.id) : [];

  grid.querySelectorAll(".player-card").forEach((card) => {
    card.addEventListener("click", async () => {
      const targetId = card.dataset.playerId;
      if (targetId === playerId) return;

      if (mode === "decoy") {
        if (!decoyCandidates.includes(targetId)) return;
        // 의사/경찰 차례의 가짜 투표는 실제 의사·경찰처럼 한 번 선택하면 바꿀 수 없다.
        const isLockedPhase = game.nightSubphase === "doctor_vote" || game.nightSubphase === "police_vote";
        if (isLockedPhase && game.decoyVotes && game.decoyVotes[playerId]) return;

        const decoyEntry = { targetId };
        if (game.nightSubphase === "police_vote") {
          // 경찰 차례의 가짜 투표는 실제 조사 결과처럼 보이도록 긍정적인 문구를 랜덤으로 붙인다.
          decoyEntry.resultText = randomDecoyPoliceResult();
        }
        // 가짜 투표도 Firestore에 기록해 관리자 화면에서 참여 현황을 확인할 수 있게 한다.
        await gameRef(code).update({ [`decoyVotes.${playerId}`]: decoyEntry });
        return;
      }

      if (mode === "day") {
        if (!(game.voteCandidates || []).includes(targetId)) return;
        await gameRef(code).update({ [`votes.${playerId}`]: targetId });
      } else if (mode === "night-mafia") {
        if (!(game.nightCandidates || []).includes(targetId)) return;
        await gameRef(code).update({ [`nightVotes.${playerId}`]: targetId });
      } else if (mode === "night-doctor") {
        const target = players.find((p) => p.id === targetId);
        if (!target || !target.alive) return;
        await gameRef(code).update({ [`doctorVotes.${playerId}`]: targetId });
      } else if (mode === "night-police") {
        if (!(game.policeCandidates || []).includes(targetId)) return;
        const target = players.find((p) => p.id === targetId);
        if (!target) return;
        // 조사는 50% 확률로 실패할 수 있다. 성공해도 정확한 직업이 아니라
        // 마피아인지 아닌지만 알려준다.
        const success = Math.random() < 0.5;
        const checkResult = { targetId, targetName: target.name, success };
        if (success) checkResult.isMafia = target.role === "mafia";
        await gameRef(code).update({ [`policeChecks.${playerId}`]: checkResult });
      }
    });
  });
}

/* ------------------------------------------------------------
   시작점: 모든 함수/변수 선언이 끝난 뒤 자동 재접속을 시도한다.
   ------------------------------------------------------------ */
autoResume();
