/* 앱 설치(홈 화면에 추가)를 위한 최소한의 서비스 워커.
   게임은 실시간(Firebase)으로만 동작하므로 파일을 캐시하지 않고 항상 네트워크에서 받는다.
   (캐시를 쓰면 수정한 코드가 태블릿에 늦게 반영될 수 있다.) */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {
  // 아무것도 가로채지 않는다: 브라우저가 평소처럼 네트워크에서 받아온다.
});
