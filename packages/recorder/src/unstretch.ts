/**
 * Some sites keep a very wide helper (a font-measuring strip) that stretches the document a moment
 * after load and pushes the real content off-screen, where it can be neither seen nor clicked.
 * When the document grows far past the window, its own containers are held to the window.
 * Clipped marquees and inner scrollers never widen the document, so they don't trigger this.
 */
export const UNSTRETCH_SCRIPT = `(() => {
  if (window.top !== window) return;
  const fix = () => {
    const root = document.documentElement;
    if (!root || !document.head) return false;
    if (document.getElementById("agentcast-unstretch")) return true;
    if (root.scrollWidth <= innerWidth * 1.5) return false;
    const style = document.createElement("style");
    style.id = "agentcast-unstretch";
    style.textContent = "html,body,body>*,main,main>*{max-width:100vw!important;}";
    document.head.append(style);
    return true;
  };
  const timer = setInterval(() => { if (fix()) clearInterval(timer); }, 120);
  setTimeout(() => clearInterval(timer), 30000);
})();`;
