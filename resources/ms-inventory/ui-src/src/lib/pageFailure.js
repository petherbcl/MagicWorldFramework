// Page failure (STORY-07.09, plan 4.13 ruling 17): a script error, an unhandled rejection or a render that React gave up on sends `failed`
// once; the client script then destroys the view (which drops the focus) and tells the server to close, so the HUD comes back.
// Pure module: main.jsx gives it the window and the bridge.
export function createFailureReport(send) {
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
    send("failed");
  };
}

export function watchFailures(target, report) {
  target.addEventListener("error", report); // script errors only: a missing image does not bubble to the window
  target.addEventListener("unhandledrejection", report);
}
