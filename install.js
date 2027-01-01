/* ============================================================
   앱 설치 버튼 (첫 화면)
   - 크롬/엣지/삼성인터넷: 브라우저의 설치 창을 바로 띄운다.
   - 아이폰/아이패드(사파리) 등 설치 창을 지원하지 않는 브라우저: 직접 설치하는 방법을 안내한다.
   - 이미 설치된 앱으로 열었으면 버튼을 숨긴다.
   app.js와 따로 두어서, Firebase 연결에 문제가 있어도 설치 버튼은 동작하게 한다.
   ============================================================ */
(function () {
  var deferredPrompt = null;

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function (err) {
        console.warn("서비스 워커 등록 실패:", err);
      });
    });
  }

  function isInstalled() {
    return (
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true
    );
  }

  function isIOS() {
    var ua = navigator.userAgent || "";
    // 아이패드는 데스크톱 사파리처럼 보이는 경우가 있어 터치 지원 여부도 함께 본다.
    return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }

  function showGuide() {
    var overlay = document.getElementById("modalOverlay");
    var box = document.getElementById("modalBox");
    if (!overlay || !box) return;
    var steps = isIOS()
      ? "<li>사파리 아래(또는 위)쪽의 <strong>공유 버튼(⬆️)</strong>을 누르세요.</li>" +
        "<li>목록에서 <strong>“홈 화면에 추가”</strong>를 누르세요.</li>" +
        "<li>오른쪽 위 <strong>“추가”</strong>를 누르면 설치가 끝나요.</li>"
      : "<li>브라우저 오른쪽 위(또는 아래)의 <strong>메뉴(⋮ 또는 ≡)</strong>를 누르세요.</li>" +
        "<li><strong>“앱 설치”</strong> 또는 <strong>“홈 화면에 추가”</strong>를 누르세요.</li>" +
        "<li>안내에 따라 <strong>“설치”</strong>를 누르면 끝나요.</li>";
    box.innerHTML =
      '<img class="install-guide-icon" src="icons/app-icon.png" alt="" />' +
      "<h2>앱 설치 방법</h2>" +
      '<ol class="install-guide-steps">' + steps + "</ol>" +
      '<button class="big-btn" id="btnInstallGuideClose">확인</button>';
    overlay.classList.add("active");
    document.getElementById("btnInstallGuideClose").addEventListener("click", function () {
      overlay.classList.remove("active");
    });
  }

  function updateButton() {
    var btn = document.getElementById("btnInstallApp");
    if (btn) btn.hidden = isInstalled();
  }

  window.addEventListener("beforeinstallprompt", function (e) {
    // 브라우저가 알아서 띄우는 작은 안내 대신, 우리 버튼을 눌렀을 때 설치 창을 띄운다.
    e.preventDefault();
    deferredPrompt = e;
  });

  window.addEventListener("appinstalled", function () {
    deferredPrompt = null;
    updateButton();
  });

  document.addEventListener("DOMContentLoaded", function () {
    var btn = document.getElementById("btnInstallApp");
    if (!btn) return;
    updateButton();
    btn.addEventListener("click", function () {
      if (deferredPrompt) {
        var p = deferredPrompt;
        deferredPrompt = null;
        p.prompt();
        p.userChoice.finally(updateButton);
      } else {
        showGuide();
      }
    });
  });
})();
